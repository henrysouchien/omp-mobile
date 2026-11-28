import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The shared core imports no React/DOM/native, Node, tmux or OMP runtime; platform access is injected.
const srcDir = join(import.meta.dir, "..", "src");
const allowedPackages = new Set(["@omp-mobile/contracts", "zod"]);
// A property named `window` (e.g. a usage meter's reset window) is not the platform global.
const forbiddenGlobals = /(?<![.\w$])(?:window|document|navigator|localStorage|process|Buffer|require)\s*[.(]/;

test("client-core source imports only contracts, zod and its own modules", () => {
  const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  expect(files.length).toBeGreaterThan(5);
  for (const file of files) {
    const source = readFileSync(join(srcDir, file), "utf8");
    const specifiers = [...source.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] ?? "");
    for (const specifier of specifiers) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) continue;
      expect({ file, specifier, allowed: allowedPackages.has(specifier) }).toEqual({ file, specifier, allowed: true });
    }
    expect({ file, usesPlatformGlobal: forbiddenGlobals.test(source) }).toEqual({ file, usesPlatformGlobal: false });
  }
});
