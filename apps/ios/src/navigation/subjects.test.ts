/// <reference types="bun" />
import { expect, test } from "bun:test";
import { subagentTranscriptKey, type ClientState } from "@omp-mobile/client-core";
import { conversationSubject, subagentDiffParams, subagentFileParams } from "./subjects";

const root = { cwd: "/work", rootSessionFile: "/sessions/root.jsonl", rootLogicalSessionId: "root" };
const target = { root, agentPath: ["design-2.OurRoster", "child.with.dots"] };

test("child local-file links retain the child session file, not the root file", () => {
  expect(subagentFileParams(target, "/sessions/root/child.jsonl", "local://report.md", 24)).toEqual({
    root: "/work", session: "/sessions/root/child.jsonl", path: "local://report.md", line: 24,
  });
  expect(subagentFileParams(target, null, "local://report.md").session).toBeUndefined();
});

test("diff navigation captures the complete target and never borrows the parent's same-turn transcript", () => {
  const params = subagentDiffParams("host", target, "turn-1", "src/file.ts");
  expect(params.target).toBe(target);
  expect(params.target?.agentPath).toEqual(["design-2.OurRoster", "child.with.dots"]);
  const parent = { transcript: [{ id: "parent" }], runState: "running" };
  const child = { transcript: [{ id: "child" }], runState: "unknown" };
  const state = { observations: { host: parent }, subagentObservations: { [subagentTranscriptKey(target)]: { snapshot: child } } } as unknown as Pick<ClientState, "observations" | "subagentObservations">;
  expect(conversationSubject(state, "host", params.target)).toBe(child);
  expect(conversationSubject(state, "host")).toBe(parent);
  expect(conversationSubject(state, "host", { root, agentPath: ["missing"] })).toBeUndefined();
});

test("same child labels under different frozen roots remain separate navigation subjects", () => {
  const other = { root: { ...root, rootLogicalSessionId: "switched", rootSessionFile: "/sessions/other.jsonl" }, agentPath: target.agentPath };
  expect(subagentTranscriptKey(other)).not.toBe(subagentTranscriptKey(target));
  expect(subagentDiffParams("host", target, "turn-1").target?.root).toBe(root);
});
