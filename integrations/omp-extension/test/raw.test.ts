import { afterEach, expect, jest, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RAW_COALESCE_PER_SECOND, RAW_STRING_MAX } from "@omp-mobile/contracts";
import { Coalescer, rawClone } from "../src/raw";

afterEach(() => jest.useRealTimers());

test("a string over RAW_STRING_MAX keeps its first and last 32 KiB around an elision marker", () => {
  const text = `${"a".repeat(60_000)}${"b".repeat(60_000)}`;
  const cloned = rawClone({ text });
  expect(cloned).toEqual({ text: `${"a".repeat(32_768)}\n…[${120_000 - 65_536} chars elided]…\n${"b".repeat(32_768)}` });
  // At the limit nothing is elided.
  const exact = "x".repeat(RAW_STRING_MAX);
  expect(rawClone(exact)).toBe(exact);
});

test("an elision never splits a surrogate pair", () => {
  // Emoji (2 UTF-16 units) between single units: both the head cut at 32768 and the tail cut land mid-pair.
  const text = `x${"😀".repeat(40_000)}y`;
  expect(rawClone(text)).toBe(`x${"😀".repeat(16_383)}\n…[${80_002 - 2 * 32_767} chars elided]…\n${"😀".repeat(16_383)}y`);
});

test("image blocks lose their bytes but keep their other fields and size", () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "image", mimeType: "image/png", data: "iVBOR".repeat(100_000), name: "shot.png" },
    ],
  };
  expect(rawClone(message)).toEqual({
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "image", mimeType: "image/png", name: "shot.png", size: 500_000 },
    ],
  });
  // Only string `data` marks bytes; an image-typed object without it is kept as is.
  expect(rawClone({ type: "image", url: "https://example.com/x.png" })).toEqual({ type: "image", url: "https://example.com/x.png" });
});

test("cycles are dropped while shared references are kept", () => {
  const node: Record<string, unknown> = { name: "a" };
  node.self = node;
  const list: unknown[] = [1];
  list.push(list);
  expect(rawClone({ first: node, second: node, list })).toEqual({ first: { name: "a" }, second: { name: "a" }, list: [1, null] });
});

test("values JSON cannot carry are converted or dropped", () => {
  const cloned = rawClone({
    fn: () => 1,
    sym: Symbol("s"),
    undef: undefined,
    big: 10n ** 20n,
    at: new Date(Date.UTC(2026, 8, 28, 10)),
    invalidDate: new Date(Number.NaN),
    nan: Number.NaN,
    inf: Number.POSITIVE_INFINITY,
    list: [() => 1, undefined, 2],
    url: new URL("https://example.com/a"),
  });
  expect(cloned).toEqual({
    big: "100000000000000000000",
    at: "2026-09-28T10:00:00.000Z",
    invalidDate: null,
    nan: null,
    inf: null,
    list: [null, null, 2],
    url: "https://example.com/a",
  });
  expect(rawClone(() => 1)).toBeUndefined();
});

test("nesting deeper than 64 levels is cut off", () => {
  let deep: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 100; i++) deep = { next: deep };
  let depth = 0;
  let node = rawClone(deep) as Record<string, unknown> | undefined;
  while (node?.next) {
    node = node.next as Record<string, unknown>;
    depth++;
  }
  expect(depth).toBe(63);
  expect(node).toEqual({});
});

test("the coalescer sends at most RAW_COALESCE_PER_SECOND items a second per key, latest wins", () => {
  jest.useFakeTimers();
  const sent: string[] = [];
  const coalescer = new Coalescer<string>(RAW_COALESCE_PER_SECOND, (item) => sent.push(item));
  // An update every 5 ms for one second: the first goes out at once, then one per 50 ms window, each the newest.
  for (let elapsed = 0; elapsed < 1000; elapsed += 5) {
    if (elapsed > 0) jest.advanceTimersByTime(5);
    coalescer.push("m1", `u${elapsed}`);
  }
  expect(sent).toHaveLength(RAW_COALESCE_PER_SECOND);
  expect(sent.slice(0, 3)).toEqual(["u0", "u45", "u95"]);
  // The last update is still waiting; flush sends it now.
  coalescer.flush();
  expect(sent.at(-1)).toBe("u995");
  coalescer.flush();
  expect(sent).toHaveLength(RAW_COALESCE_PER_SECOND + 1);
});

test("keys are limited independently and flush sends waiting items in the order their latest arrived", () => {
  jest.useFakeTimers();
  const sent: string[] = [];
  const coalescer = new Coalescer<string>(RAW_COALESCE_PER_SECOND, (item) => sent.push(item));
  coalescer.push("a", "a1");
  coalescer.push("b", "b1");
  expect(sent).toEqual(["a1", "b1"]);
  coalescer.push("a", "a2");
  coalescer.push("b", "b2");
  coalescer.push("a", "a3");
  expect(sent).toEqual(["a1", "b1"]);
  coalescer.flush();
  expect(sent).toEqual(["a1", "b1", "b2", "a3"]);
  // Flushed items count as sent: the next update waits for its window again.
  coalescer.push("a", "a4");
  expect(sent).toHaveLength(4);
  jest.advanceTimersByTime(1000 / RAW_COALESCE_PER_SECOND);
  expect(sent.at(-1)).toBe("a4");
  // Cleared items are never sent.
  coalescer.push("a", "a5");
  coalescer.clear();
  jest.advanceTimersByTime(1000);
  expect(sent).toEqual(["a1", "b1", "b2", "a3", "a4"]);
});

// OMP keeps running the bundle it imported, so an update installed before the first hello must not change
// the version that bridge reports.
test("the bridge version hashes the bundle as imported; a later change to the file does not alter it", async () => {
  // Keep the output under the workspace so its external contracts import resolves to the already loaded package.
  const dir = mkdtempSync(join(import.meta.dir, ".ompm-version-"));
  try {
    const bundle = join(dir, "raw.js");
    // Use the real CLI output: an in-process Bun.build maps import.meta.path back to the source file.
    // Contracts are unrelated to version hashing; do not rebuild their schema/zod graph for this assertion.
    const built = Bun.spawnSync([
      process.execPath, "build", join(import.meta.dir, "..", "src", "raw.ts"),
      "--target", "bun", "--external", "@omp-mobile/contracts", "--outfile", bundle,
    ]);
    expect(built.exitCode).toBe(0);
    const loaded = createHash("sha256").update(readFileSync(bundle)).digest("hex").slice(0, 8);
    // Dynamic: the module under test is the freshly built bundle file, loaded the way OMP loads the bridge.
    const mod: { BRIDGE_VERSION: string } = await import(bundle);
    expect(mod.BRIDGE_VERSION).toBe(`0.1.0+${loaded}`);
    // A newer bridge installed over the running one.
    appendFileSync(bundle, "\n// a newer bridge\n");
    expect(createHash("sha256").update(readFileSync(bundle)).digest("hex").slice(0, 8)).not.toBe(loaded);
    expect(mod.BRIDGE_VERSION).toBe(`0.1.0+${loaded}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000); // Local allowance for the CLI process and module import under load, not an in-memory unit test.
