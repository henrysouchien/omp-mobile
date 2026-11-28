import { describe, expect, test } from "bun:test";
import type { ClientMessage, TerminalStatusMsg } from "@omp-mobile/contracts";
import { TerminalRegistry } from "../src/terminal";
import { scope } from "./fakes";

function registry(knownGeneration?: string) {
  const sent: ClientMessage[] = [];
  let op = 0;
  let detaches = 0;
  const reg = new TerminalRegistry({
    isReady: () => true,
    send: (msg) => {
      sent.push(msg);
      return true;
    },
    nextOperationId: () => `op-${++op}`,
    scope: () => scope,
    knownGeneration: () => knownGeneration,
    detached: () => {
      detaches += 1;
    },
  });
  return { reg, sent, detached: () => detaches };
}

const status = (generation: string): TerminalStatusMsg => ({
  t: "terminal.status",
  terminalId: "$3",
  generation,
  status: "attached",
  owner: "external",
  managedController: "phone",
  independentLocalInputPossible: true,
});

const noop = { readOnly: false, onOutput: () => {}, onStatus: () => {} };

describe("TerminalRegistry retention", () => {
  test("a detached attachment is no longer held", () => {
    const { reg } = registry("$3-1");
    const attachment = reg.attach("$3", noop);
    reg.handleStatus(status("$3-1"));
    expect(reg.has("$3")).toBe(true);
    attachment.detach();
    expect(reg.has("$3")).toBe(false);
  });

  test("a detach before the generation is known is held until the status names it, then released", () => {
    const { reg, sent } = registry(undefined);
    const attachment = reg.attach("$3", noop);
    attachment.detach();
    expect(reg.has("$3")).toBe(true);
    expect(sent.filter((m) => m.t === "terminal.detach")).toHaveLength(0);
    reg.handleStatus(status("$3-9"));
    expect(sent.filter((m) => m.t === "terminal.detach")).toEqual([expect.objectContaining({ generation: "$3-9" })]);
    expect(reg.has("$3")).toBe(false);
  });

  test("releasing a replaced attachment keeps its replacement", () => {
    const { reg } = registry("$3-1");
    const first = reg.attach("$3", noop);
    const second = reg.attach("$3", noop);
    expect(first.state).toBe("detached");
    expect(reg.has("$3")).toBe(true);
    reg.handleStatus(status("$3-1"));
    expect(second.state).toBe("attached");
  });

  test("a drop without reconnect releases every attachment", () => {
    const { reg } = registry("$3-1");
    reg.attach("$3", noop);
    reg.dropped(false);
    expect(reg.has("$3")).toBe(false);
  });

  test("each answered detach (accepted or fenced out as stale) reports once; other answers do not", () => {
    const { reg, sent, detached } = registry("$3-1");
    reg.attach("$3", noop).detach();
    reg.attach("$4", noop).detach();
    const [first, second] = sent.filter((m) => m.t === "terminal.detach").map((m) => m.clientOperationId);
    reg.handleResult({ t: "request.result", clientOperationId: "unrelated", targetGeneration: null, outcome: "accepted" });
    expect(detached()).toBe(0);
    expect(reg.handleResult({ t: "request.result", clientOperationId: first!, targetGeneration: "$3-1", outcome: "accepted" })).toBe(true);
    reg.handleResult({ t: "request.result", clientOperationId: first!, targetGeneration: "$3-1", outcome: "accepted" });
    expect(detached()).toBe(1);
    reg.handleStale({ t: "terminal.stale", clientOperationId: second!, terminalId: "$4", generation: "$3-1", currentGeneration: null, outcome: "rejected" });
    expect(detached()).toBe(2);
  });

  test("a detach unanswered when the socket drops never reports", () => {
    const { reg, sent, detached } = registry("$3-1");
    reg.attach("$3", noop).detach();
    const [op] = sent.filter((m) => m.t === "terminal.detach").map((m) => m.clientOperationId);
    reg.dropped(true);
    reg.handleResult({ t: "request.result", clientOperationId: op!, targetGeneration: "$3-1", outcome: "accepted" });
    expect(detached()).toBe(0);
  });
});
