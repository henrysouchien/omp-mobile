import { describe, expect, test } from "bun:test";
import type { TranscriptEntry } from "@omp-mobile/contracts";
import {
  decodeAnswerDrafts,
  decodeDrafts,
  echoedAfter,
  encodeAnswerDrafts,
  encodeDrafts,
  pruneAnswerDrafts,
  recoverDraft,
  resolveSend,
  restoredText,
  withAnswerDraft,
  type AnswerDraft,
  type StoredDraft,
} from "../src";

const user = (id: string, text: string): TranscriptEntry => ({ id, kind: "user", text, partial: false });
const assistant = (id: string, text: string): TranscriptEntry => ({ id, kind: "assistant", markdown: text, partial: false });

describe("send outcome", () => {
  test("only sent/accepted drop the text; a refusal restores it; an unknown answer restores it unconfirmed", () => {
    expect(resolveSend("sent")).toBe("delivered");
    expect(resolveSend("accepted")).toBe("delivered");
    expect(resolveSend("rejected")).toBe("restore");
    expect(resolveSend("unknown")).toBe("restore-unconfirmed");
    expect(resolveSend("error")).toBe("restore-unconfirmed");
  });

  test("restored text goes in front of anything typed since the tap", () => {
    expect(restoredText("fix the test", "")).toBe("fix the test");
    expect(restoredText("fix the test", "  ")).toBe("fix the test");
    expect(restoredText("fix the test", "and lint\n")).toBe("fix the test\nand lint");
  });
});

describe("echo detection", () => {
  const before = [user("m0", "hello"), assistant("m1", "hi")];

  test("a user row with the same text after the last one at send time is the echo", () => {
    const pending = { text: "hello", afterUserId: "m0" };
    expect(echoedAfter(before, pending)).toBe(false);
    expect(echoedAfter([...before, user("m2", "  hello \n")], pending)).toBe(true);
    expect(echoedAfter([...before, user("m2", "hello again")], pending)).toBe(false);
  });

  test("with no user row at send time, any matching user row is the echo", () => {
    expect(echoedAfter([assistant("m0", "hello"), user("m1", "go")], { text: "go", afterUserId: null })).toBe(true);
  });

  test("a rewritten history (the anchor row is gone) never clears the text", () => {
    expect(echoedAfter([user("m0", "go")], { text: "go", afterUserId: "m7" })).toBe(false);
  });
});

describe("drafts.json", () => {
  test("a prompt on the wire survives a force-quit and comes back unconfirmed in front of the typed text", () => {
    const stored = new Map<string, StoredDraft>([
      ["/s/a.jsonl", { text: "typed after send", sending: { text: "run the tests", afterUserId: "m4" } }],
    ]);
    const reloaded = decodeDrafts(encodeDrafts(stored) ?? "");
    expect(recoverDraft(reloaded.get("/s/a.jsonl"))).toEqual({
      text: "run the tests\ntyped after send",
      unconfirmed: { text: "run the tests", afterUserId: "m4" },
    });
  });

  test("a prompt on the wire with an empty composer is still stored", () => {
    const encoded = encodeDrafts(new Map([["sess-1", { text: "", sending: { text: "go", afterUserId: null } }]]));
    expect(recoverDraft(decodeDrafts(encoded ?? "").get("sess-1"))).toEqual({
      text: "go",
      unconfirmed: { text: "go", afterUserId: null },
    });
  });

  test("plain drafts keep the flat { key: text } format and read back without a pending send", () => {
    const encoded = encodeDrafts(new Map([["sess-1", { text: "draft", sending: null }]]));
    expect(encoded).toBe(JSON.stringify({ "sess-1": "draft" }));
    expect(recoverDraft(decodeDrafts(encoded ?? "").get("sess-1"))).toEqual({ text: "draft", unconfirmed: null });
  });

  test("nothing typed and nothing on the wire removes the file", () => {
    expect(encodeDrafts(new Map([["sess-1", { text: "", sending: null }]]))).toBeNull();
  });

  test("unreadable files and malformed entries are dropped, readable ones kept", () => {
    expect(decodeDrafts("{not json").size).toBe(0);
    expect(decodeDrafts("[1,2]").size).toBe(0);
    const map = decodeDrafts(
      JSON.stringify({ a: "keep", b: 3, c: { text: 1 }, d: "", e: { text: "x", sending: { text: "" } } }),
    );
    expect([...map]).toEqual([
      ["a", { text: "keep", sending: null }],
      ["e", { text: "x", sending: null }],
    ]);
  });
});

describe("answer drafts (per interaction)", () => {
  test("typed custom answers survive a force-quit per interaction and question", () => {
    let map = new Map<string, AnswerDraft>();
    map = withAnswerDraft(map, "ask:call-1", "sess-1", "q1", "use postgres");
    map = withAnswerDraft(map, "ask:call-1", "sess-1", "q2", "port 5433");
    map = withAnswerDraft(map, "ask:call-2", "sess-2", "q1", "yes");
    const reloaded = decodeAnswerDrafts(encodeAnswerDrafts(map) ?? "");
    expect(reloaded.get("ask:call-1")).toEqual({ logicalSessionId: "sess-1", customInputs: { q1: "use postgres", q2: "port 5433" } });
    expect(reloaded.get("ask:call-2")).toEqual({ logicalSessionId: "sess-2", customInputs: { q1: "yes" } });
  });

  test("clearing the last typed text drops the interaction, and nothing left removes the file", () => {
    let map = withAnswerDraft(new Map(), "ask:call-1", "sess-1", "q1", "a");
    map = withAnswerDraft(map, "ask:call-1", "sess-1", "q2", "b");
    map = withAnswerDraft(map, "ask:call-1", "sess-1", "q1", "");
    expect(map.get("ask:call-1")?.customInputs).toEqual({ q2: "b" });
    map = withAnswerDraft(map, "ask:call-1", "sess-1", "q2", "");
    expect(map.has("ask:call-1")).toBe(false);
    expect(encodeAnswerDrafts(map)).toBeNull();
  });

  test("an interaction that left its session's pending list is pruned; other sessions' drafts are kept", () => {
    let map = withAnswerDraft(new Map(), "ask:call-1", "sess-1", "q1", "gone");
    map = withAnswerDraft(map, "ask:call-2", "sess-1", "q1", "still pending");
    map = withAnswerDraft(map, "ask:call-9", "sess-2", "q1", "other session");
    const pruned = pruneAnswerDrafts(map, "sess-1", ["ask:call-2"]);
    expect([...pruned.keys()]).toEqual(["ask:call-2", "ask:call-9"]);
    expect(map.has("ask:call-1")).toBe(true);
    expect(pruneAnswerDrafts(pruned, "sess-1", ["ask:call-2"])).toBe(pruned);
  });

  test("unreadable files and malformed entries are dropped, readable ones kept", () => {
    expect(decodeAnswerDrafts("{not json").size).toBe(0);
    expect(decodeAnswerDrafts("[1]").size).toBe(0);
    const map = decodeAnswerDrafts(
      JSON.stringify({
        a: { logicalSessionId: "s", customInputs: { q1: "keep", q2: "", q3: 4 } },
        b: { logicalSessionId: "", customInputs: { q1: "x" } },
        c: { logicalSessionId: "s", customInputs: ["x"] },
        d: { logicalSessionId: "s", customInputs: { q1: "" } },
        e: "text",
      }),
    );
    expect([...map]).toEqual([["a", { logicalSessionId: "s", customInputs: { q1: "keep" } }]]);
  });
});
