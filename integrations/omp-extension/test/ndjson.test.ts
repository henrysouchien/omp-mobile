import { expect, test } from "bun:test";
import { LineDecoder } from "../src/ndjson";

test("multi-byte UTF-8 split across reads at every byte boundary decodes intact", () => {
  const unit = "漢字かな🙂👩\u200d💻e\u0301 Ω";
  const text = unit.repeat(Math.ceil(20_000 / unit.length));
  const frame = JSON.stringify({ t: "ipc.prompt", text });
  const bytes = new TextEncoder().encode(`${frame}\n${frame}\n`);
  // Split the stream into reads of every size from 1 to 7 bytes, so every sequence lands on a boundary.
  for (let size = 1; size <= 7; size++) {
    const lines = new LineDecoder();
    const out: string[] = [];
    for (let at = 0; at < bytes.length; at += size) out.push(...lines.push(bytes.subarray(at, at + size)));
    expect(out).toEqual([frame, frame]);
    expect(lines.pendingLength).toBe(0);
  }
});

test("keeps the unterminated tail until its newline arrives", () => {
  const lines = new LineDecoder();
  const encoder = new TextEncoder();
  expect(lines.push(encoder.encode('{"a":1}\n{"b"'))).toEqual(['{"a":1}']);
  expect(lines.pendingLength).toBe(4);
  expect(lines.push(encoder.encode(":2}\n\n"))).toEqual(['{"b":2}', ""]);
  expect(lines.pendingLength).toBe(0);
});
