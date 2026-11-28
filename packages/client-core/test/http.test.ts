import { describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { HTTP_TIMEOUT_MS, httpRequest } from "../src/http";
import { PROTOCOL_MISMATCH } from "../src/errors";
import type { FetchLike } from "../src/types";
import { FakeTimers } from "./fakes";

const target = { baseUrl: "http://127.0.0.1:47831", token: "credential" };
const schema = z.object({ value: z.string() });
const stalled = () => new Promise<never>(() => {});

// Do not use the wall-clock flush helper: these tests own the complete request deadline.
async function microtasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("HTTP request deadline", () => {
  test("keeps existing request headers/body and clears its timer and external listener on success", async () => {
    const timers = new FakeTimers();
    const external = new AbortController();
    const added = spyOn(external.signal, "addEventListener");
    const removed = spyOn(external.signal, "removeEventListener");
    const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return { status: 200, ok: true, text: async () => '{"value":"ok"}' };
    };

    expect(await httpRequest(fetch, target, "POST", "/v1/example", schema, { query: "hello" }, {
      timers,
      signal: external.signal,
    })).toEqual({ value: "ok" });
    expect(calls[0]).toMatchObject({
      url: `${target.baseUrl}/v1/example`,
      init: {
        method: "POST",
        headers: { accept: "application/json", authorization: "Bearer credential", "content-type": "application/json" },
        body: '{"query":"hello"}',
      },
    });
    expect(calls[0]?.init?.signal?.aborted).toBe(false);
    expect(timers.pending.size).toBe(0);
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith("abort", added.mock.calls[0]?.[1]);
    external.abort(new Error("too late"));
    expect(calls[0]?.init?.signal?.aborted).toBe(false);
  });

  test("settles and aborts a fetch that never returns headers, even when fetch ignores abort", async () => {
    const timers = new FakeTimers();
    const signals: AbortSignal[] = [];
    const fetch: FetchLike = async (_url, init) => {
      signals.push(init!.signal!);
      return stalled();
    };
    const request = httpRequest(fetch, target, "GET", "/v1/example", schema, undefined, { timers });
    expect(timers.delays).toEqual([HTTP_TIMEOUT_MS]);

    timers.advance(HTTP_TIMEOUT_MS);

    await expect(request).rejects.toMatchObject({
      code: "client.network",
      message: `request to /v1/example failed: request timed out after ${HTTP_TIMEOUT_MS}ms`,
    });
    expect(signals[0]?.aborted).toBe(true);
    expect(timers.pending.size).toBe(0);
  });

  test("uses a per-call deadline without changing the 15 s default for subsequent requests", async () => {
    const timers = new FakeTimers();
    const fetch: FetchLike = async () => stalled();
    const overridden = httpRequest(fetch, target, "GET", "/v1/usage", schema, undefined, {
      timers,
      timeoutMs: 40_000,
    });
    expect(HTTP_TIMEOUT_MS).toBe(15_000);
    expect(timers.delays).toEqual([40_000]);
    timers.advance(40_000);
    await expect(overridden).rejects.toMatchObject({
      code: "client.network",
      message: "request to /v1/usage failed: request timed out after 40000ms",
    });

    const ordinary = httpRequest(fetch, target, "GET", "/v1/example", schema, undefined, { timers });
    expect(timers.delays).toEqual([15_000]);
    timers.advance(15_000);
    await expect(ordinary).rejects.toMatchObject({
      code: "client.network",
      message: "request to /v1/example failed: request timed out after 15000ms",
    });
    expect(timers.pending.size).toBe(0);
  });

  test.each([200, 503])("includes a stalled %i response body in the original header deadline", async (status) => {
    const timers = new FakeTimers();
    const external = new AbortController();
    const signals: AbortSignal[] = [];
    let readingBody = false;
    const fetch: FetchLike = async (_url, init) => {
      signals.push(init!.signal!);
      timers.advance(HTTP_TIMEOUT_MS - 1);
      return {
        status,
        ok: status === 200,
        text: () => {
          readingBody = true;
          return stalled();
        },
      };
    };
    const request = httpRequest(fetch, target, "GET", "/v1/example", schema, undefined, {
      timers,
      signal: external.signal,
    });
    await microtasks();
    expect(readingBody).toBe(true);
    expect(signals[0]?.aborted).toBe(false);

    timers.advance(1);

    await expect(request).rejects.toMatchObject({ code: "client.network" });
    expect(signals[0]?.aborted).toBe(true);
    expect(external.signal.aborted).toBe(false);
    expect(timers.pending.size).toBe(0);
  });

  test("does not start fetch for an already aborted external signal", async () => {
    const timers = new FakeTimers();
    const external = new AbortController();
    external.abort(new Error("caller cancelled"));
    let calls = 0;
    const fetch: FetchLike = async () => {
      calls++;
      return stalled();
    };

    await expect(httpRequest(fetch, target, "GET", "/v1/example", schema, undefined, {
      timers,
      signal: external.signal,
    })).rejects.toMatchObject({ code: "client.network", message: "request to /v1/example failed: caller cancelled" });
    expect(calls).toBe(0);
    expect(timers.pending.size).toBe(0);
  });

  test.each(["headers", "body"])("external cancellation settles a stalled %s read and forwards its reason", async (phase) => {
    const timers = new FakeTimers();
    const external = new AbortController();
    const added = spyOn(external.signal, "addEventListener");
    const removed = spyOn(external.signal, "removeEventListener");
    const signals: AbortSignal[] = [];
    const fetch: FetchLike = async (_url, init) => {
      signals.push(init!.signal!);
      if (phase === "headers") return stalled();
      return { status: 200, ok: true, text: stalled };
    };
    const request = httpRequest(fetch, target, "GET", "/v1/example", schema, undefined, {
      timers,
      signal: external.signal,
    });
    await microtasks();
    const reason = new Error("caller cancelled");

    external.abort(reason);

    await expect(request).rejects.toMatchObject({ code: "client.network", message: "request to /v1/example failed: caller cancelled" });
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[0]?.reason).toBe(reason);
    expect(timers.pending.size).toBe(0);
    expect(removed).toHaveBeenCalledWith("abort", added.mock.calls[0]?.[1]);
  });

  test("cleans up when fetch rejects without waiting for the deadline", async () => {
    const timers = new FakeTimers();
    const external = new AbortController();
    const removed = spyOn(external.signal, "removeEventListener");
    const fetch: FetchLike = async () => { throw new Error("offline"); };

    await expect(httpRequest(fetch, target, "GET", "/v1/example", schema, undefined, {
      timers,
      signal: external.signal,
    })).rejects.toMatchObject({ code: "client.network", message: "request to /v1/example failed: offline" });
    expect(timers.pending.size).toBe(0);
    expect(removed).toHaveBeenCalledTimes(1);
  });

  test("cleans up when the response body rejects", async () => {
    const timers = new FakeTimers();
    const fetch: FetchLike = async () => ({
      status: 200,
      ok: true,
      text: async () => { throw new Error("body read failed"); },
    });

    await expect(httpRequest(fetch, target, "GET", "/v1/example", schema, undefined, { timers }))
      .rejects.toMatchObject({ code: "client.network", message: "request to /v1/example failed: body read failed" });
    expect(timers.pending.size).toBe(0);
  });

  test.each([
    { status: 401, text: '{"error":{"code":"revoked","detail":"device revoked"}}', code: "revoked" },
    { status: 503, text: "unavailable", code: "client.http-503" },
    { status: 200, text: '{"value":123}', code: PROTOCOL_MISMATCH },
  ])("keeps response error semantics and clears the deadline for $code", async ({ status, text, code }) => {
    const timers = new FakeTimers();
    const fetch: FetchLike = async () => ({ status, ok: status === 200, text: async () => text });

    await expect(httpRequest(fetch, target, "GET", "/v1/example", schema, undefined, { timers }))
      .rejects.toMatchObject({ code, status });
    expect(timers.pending.size).toBe(0);
  });
});
