import { describe, expect, test } from "bun:test";
import { HostsResponse, parseTolerant, parseWith, ServerMessage, TerminalsResponse } from "../src";
import { hostSummary as sampleHost } from "./samples";

describe("parseTolerant", () => {
  test("the strict schema still refuses what the tolerant reader gives up, and the caller's value is not touched", () => {
    const body = { hosts: [{ ...sampleHost, glow: true }], page: 2 };
    const strict = parseWith(HostsResponse, body);
    expect(strict.ok).toBe(false);
    expect(strict.ok ? [] : strict.issues.map((issue) => issue.path).sort()).toEqual(["hosts.0.glow", "page"]);

    const tolerant = parseTolerant(HostsResponse, body);
    expect(tolerant).toMatchObject({ ok: true, message: { hosts: [sampleHost] } });
    expect(tolerant.ok ? tolerant.repaired.map((problem) => [problem.path, problem.code, problem.received]).sort() : []).toEqual([
      ["", "unrecognized_keys", "page"],
      ["hosts.0", "unrecognized_keys", "glow"],
    ]);
    expect(body).toEqual({ hosts: [{ ...sampleHost, glow: true }], page: 2 });
  });

  test("a message that fits is returned with nothing repaired; JSON text is accepted like a decoded value", () => {
    expect(parseTolerant(HostsResponse, JSON.stringify({ hosts: [sampleHost] }))).toEqual({ ok: true, message: { hosts: [sampleHost] }, repaired: [] });
    expect(parseTolerant(HostsResponse, "{not json")).toMatchObject({ ok: false, error: expect.stringContaining("invalid JSON") });
  });

  test("which lists may lose a row is the reader's choice", () => {
    const terminal = { terminalId: "$1" };
    expect(parseTolerant(TerminalsResponse, { terminals: [terminal] }).ok).toBe(false);
    expect(parseTolerant(TerminalsResponse, { terminals: [terminal] }, { rowLists: ["terminals"] })).toMatchObject({ ok: true, message: { terminals: [] } });
  });

  test("what cannot be repaired is reported as the original failure", () => {
    const unknownType = parseTolerant(ServerMessage, { t: "companion.announcement", text: "hi" });
    expect(unknownType.ok).toBe(false);
    expect(unknownType.ok ? [] : unknownType.issues.map((issue) => issue.path)).toEqual(["t"]);
    expect(parseTolerant(HostsResponse, { hosts: "none" })).toMatchObject({ ok: false, issues: [{ path: "hosts" }] });
  });
});
