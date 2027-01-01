import { assert, it } from "@effect/vitest";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import { finalCost, generationID, router } from "./router";
import { makeStore, month } from "../store";
import { testCipher } from "../testing/cipher";
import { memorySql } from "../testing/sqlite";

const billingDate = Date.UTC(2026, 0, 15);
const m = month(billingDate);

beforeEach(() => {
  vi.setSystemTime(billingDate);
});

afterEach(() => {
  vi.useRealTimers();
});

it("finds the generation after a keepalive when there is no ID header", async () => {
  const body =
    'event: ping\ndata: {"type":"ping"}\n\nevent: message_start\ndata: {"type":"message_start","message":{"id":"gen-ok"}}\n\n';

  const response = new Response(body);
  expect(await generationID(response)).toBe("gen-ok");
  expect(await response.text()).toBe(body);
});

it.effect("retries only receipt reads at bounded intervals until the BYOK cost is final", () =>
  Effect.gen(function* () {
    const times: Array<number> = [];
    const now = yield* Clock.Clock;

    const cost = finalCost("gen-test", async (id) => {
      times.push(now.currentTimeMillisUnsafe());

      if (times.length === 1) return new Response(null, { status: 404 });

      return Response.json({
        data: {
          id,
          is_byok: true,
          total_cost: 0,
          upstream_inference_cost: times.length < 6 ? null : 0.002,
          cancelled: null,
          finish_reason: "stop",
        },
      });
    });

    const fiber = yield* Effect.forkChild(cost);
    yield* TestClock.adjust(10_250);
    assert.strictEqual(yield* Fiber.join(fiber), 1000);
    assert.deepStrictEqual(times, [0, 150, 750, 2250, 5250, 10_250]);
  }),
);

it.effect("aborts a stalled receipt lookup at the deadline", () =>
  Effect.gen(function* () {
    let aborted = 0;

    const fiber = yield* Effect.forkChild(
      finalCost(
        "gen-stalled",
        (_id, signal) =>
          new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              aborted++;
              reject(new Error("stopped"));
            });
          }),
      ).pipe(Effect.flip),
    );

    yield* TestClock.adjust(17_999);
    assert.strictEqual(aborted, 0);
    yield* TestClock.adjust(1);
    assert.strictEqual((yield* Fiber.join(fiber)).name, "TimeoutError");
    assert.strictEqual(aborted, 1);
  }),
);

it.effect("rejects a mismatched generation immediately", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      finalCost("gen-test", async () =>
        Response.json({
          data: {
            id: "gen-other",
            is_byok: true,
            total_cost: 0,
            upstream_inference_cost: 0,
            cancelled: false,
            finish_reason: "stop",
          },
        }),
      ),
    );

    assert.strictEqual(error.message, "Wrong generation");
    assert.strictEqual(yield* Clock.currentTimeMillis, 0);
  }),
);

const request = (signal?: AbortSignal) =>
  new Request("https://ollama.com/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "deepseek-v4.1-flash:1214",
      tools: [],
      stream: true,
      fallbacks: "default",
      messages: [],
    }),
    signal: signal ?? null,
  });

const fixture = (
  reply?: () => Response | Promise<Response>,
  lookup?: (id: string) => Promise<Response>,
) => {
  const sql = memorySql();
  const store = makeStore(sql, testCipher());
  store.setToken({ token: "synthetic", envelope: "enc:synthetic" });
  const calls: Array<string> = [];
  const cancelled: Array<string> = [];

  const data = {
    is_byok: true,
    upstream_inference_cost: 0.002,
    total_cost: 0,
    cancelled: false,
    finish_reason: "stop",
  };

  const start = (
    cap = 1e9,
    receipt: (key: string) => Promise<string | null> = async () => null,
    ollamaUsage?: (key: string) => Promise<number | null>,
  ) =>
    router({
      store,
      cap,
      background: (task) => {
        void task;
      },
      send: async (key, body) => {
        expect(store.secret("inference_pending")).toContain(key);
        expect(body).toContain('"model":"deepseek-v4.1-flash:1214"');
        expect(body).not.toContain('"fallbacks":');
        calls.push(key);

        return (
          reply?.() ??
          new Response("stream", { headers: { "x-generation-id": `gen-${calls.length}` } })
        );
      },
      lookup: lookup ?? (async (id) => Response.json({ data: { id, ...data } })),
      receipt,
      ...(ollamaUsage && { ollamaUsage }),
      cancel: async (id) => {
        cancelled.push(id);
      },
    });

  const boot = (...args: Parameters<typeof start>) => start(...args).fetch;

  return { store, calls, data, boot, start, cancelled };
};

it("starts a durable grace period on first observation and absorbs only the expired grant", async () => {
  const { store, start, calls } = fixture();
  const key = "grant-lost";
  store.reserveInference(JSON.stringify({ key, month: m, generation: null, sequence: 1 }));
  const read = vi.fn(async () => null);
  const recover = () => Effect.runPromise(start(undefined, read).recoverIdle);
  await expect(recover()).rejects.toThrow("Missing generation");
  vi.setSystemTime(billingDate + 1_799_999);
  await expect(recover()).rejects.toThrow("Missing generation");
  expect(store.secret("inference_pending")).toContain(key);
  vi.setSystemTime(billingDate + 1_800_000);
  await recover();
  await recover();
  expect(read).toHaveBeenCalledTimes(3);
  expect(store.secret("inference_pending")).toBeNull();
  expect(store.secret(`inference_absorbed:${key}`)).toContain(key);
  expect(store.used(m)).toBe(0);
  expect(calls).toEqual([]);
  expect(await (await start().fetch(request())).text()).toBe("stream");
  await vi.waitFor(() => expect(store.used(m)).toBe(1000));
});

it("gives legacy generations a full recovery window without requiring the retired provider", async () => {
  const store = makeStore(memorySql(), testCipher());
  const scheduleRecovery = vi.fn(async () => {});
  const send = vi.fn(async () => new Response());

  const boot = () =>
    router({
      store,
      cap: 1000,
      background: () => {},
      send,
      scheduleRecovery,
      receipt: async () => null,
      cancel: async () => {},
    });

  store.reserveInference(JSON.stringify({ key: "legacy", month: m, generation: "gen-legacy" }));
  await expect(Effect.runPromise(boot().recoverIdle)).rejects.toThrow(
    "Legacy generation requires receipt review",
  );
  expect(scheduleRecovery).toHaveBeenCalledTimes(1);
  vi.setSystemTime(billingDate + 1_800_000);
  await Effect.runPromise(boot().recoverIdle);
  expect(store.secret("inference_pending")).toBeNull();
  expect(store.secret("inference_absorbed:legacy")).toContain("gen-legacy");
  expect(store.used(m)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("absorbs an expired Ollama stream after the last check and ignores late evidence", async () => {
  const { store, start, calls } = fixture();
  const key = "grant-stream";

  const saved = JSON.stringify({
    key,
    month: m,
    generation: `gen-ollama-${key}`,
    deadline: billingDate,
  });

  store.reserveInference(saved);
  const usage = vi.fn<() => Promise<number | null>>(async () => null);
  const recovery = start(undefined, undefined, usage).recoverIdle;
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(recovery);
      yield* TestClock.adjust(10_250);
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(usage).toHaveBeenCalledTimes(6);
  expect(store.secret("inference_pending")).toBeNull();
  expect(store.secret(`inference_absorbed:${key}`)).toContain(key);
  usage.mockResolvedValue(1500);
  await Effect.runPromise(recovery);
  expect(store.settle(saved, m, 1500, key)).toBe(false);
  expect(store.used(m)).toBe(0);
  expect(calls).toEqual([]);
});

it("settles final Ollama usage at the deadline before treating a grant as lost", async () => {
  const { store, start } = fixture();
  const key = "grant-last";
  store.reserveInference(
    JSON.stringify({ key, month: m, generation: `gen-ollama-${key}`, deadline: billingDate }),
  );
  const usage = vi.fn(async () => 17);
  await Effect.runPromise(start(undefined, undefined, usage).reconcile);
  expect(store.used(m)).toBe(17);
  expect(store.secret(`inference_absorbed:${key}`)).toBeNull();
});

it("recovers only the matching Ollama charge after eviction, without an OpenRouter lookup", async () => {
  const lookup = vi.fn(async () => Response.json({}));
  const { store, start } = fixture(undefined, lookup);
  const key = "grant-trial";
  const usage = vi.fn(async () => 660);
  store.reserveInference(JSON.stringify({ key, month: m, generation: "gen-ollama-grant-other" }));
  await expect(Effect.runPromise(start(undefined, undefined, usage).reconcile)).rejects.toThrow();
  expect(usage).not.toHaveBeenCalled();
  expect(store.used(m)).toBe(0);
  store.setSecret(
    "inference_pending",
    JSON.stringify({ key, month: m, generation: null, sequence: 1 }),
  );

  const recover = () =>
    Effect.runPromise(start(undefined, async () => `gen-ollama-${key}`, usage).reconcile);

  await recover();
  await recover();
  expect(store.used(m)).toBe(660);
  expect(usage).toHaveBeenCalledExactlyOnceWith(key);
  expect(lookup).not.toHaveBeenCalled();
});

it.each([400, 401, 402, 403, 404, 429])(
  "releases a rejected request (%i) without replay",
  async (status) => {
    const { store, calls, boot } = fixture(() => new Response(null, { status }));
    expect((await boot()(request())).status).toBe(status);
    expect(store.secret("inference_pending")).toBeNull();
    expect((await boot()(request())).status).toBe(status);
    expect(calls).toHaveLength(2);
    expect(store.used(m)).toBe(0);
  },
);

it("lets another account work while a cancelled receipt is pending", async () => {
  const ready = Promise.withResolvers<Response>();
  const first = fixture(undefined, () => ready.promise);
  const second = fixture();
  const abort = new AbortController();
  const response = await first.boot(1000)(request(abort.signal));
  abort.abort();
  await expect(response.text()).rejects.toThrow();
  expect(first.store.used(m)).toBe(0);
  expect(await (await second.boot(1000)(request())).text()).toBe("stream");
  await vi.waitFor(() => expect(second.store.used(m)).toBe(1000));
  ready.resolve(Response.json({ data: { id: "gen-1", ...first.data, cancelled: true } }));
  await vi.waitFor(() => expect(first.store.used(m)).toBe(1000));
});

it("unblocks a failed SDK start only on proof the grant was unused", async () => {
  const { boot, calls, store } = fixture(() => {
    throw new Error("SDK startup failed");
  });

  const run = boot(1e9, async () => "unused");
  await expect(run(request())).rejects.toThrow("SDK startup failed");
  expect(store.secret("inference_pending")).toBeNull();
  await expect(run(request())).rejects.toThrow("SDK startup failed");
  expect(calls).toHaveLength(2);
  expect(store.used(m)).toBe(0);
});

it("delivers the answer while retrying missing and unfinished receipts without another generation", async () => {
  let lookups = 0;

  const { boot, store, calls } = fixture(undefined, async (id) => {
    if (++lookups === 1) return new Response(null, { status: 404 });

    if (lookups === 2)
      return Response.json({
        data: {
          id,
          is_byok: true,
          total_cost: 0,
          upstream_inference_cost: null,
          cancelled: null,
          finish_reason: null,
        },
      });

    return Response.json({
      data: {
        id,
        is_byok: true,
        total_cost: 0,
        upstream_inference_cost: 0.002,
        cancelled: null,
        finish_reason: "stop",
      },
    });
  });

  expect(await (await boot()(request())).text()).toBe("stream");
  await vi.waitFor(() => expect(store.used(m)).toBe(1000), { timeout: 2000 });
  expect(calls).toHaveLength(1);
  expect(lookups).toBe(3);
});

it("settles a stopped request without another user turn", async () => {
  const { boot, store, data } = fixture();
  data.cancelled = true;
  const abort = new AbortController();
  const response = await boot()(request(abort.signal));
  abort.abort();
  await expect(response.text()).rejects.toThrow();
  await vi.waitFor(() => expect(store.used(m)).toBe(1000));
});

it("settles a cancellation before headers from durable dispatch evidence", async () => {
  const started = Promise.withResolvers<void>();
  const headers = Promise.withResolvers<Response>();

  const { boot, calls, store } = fixture(() => {
    started.resolve();

    return headers.promise;
  });

  const run = boot(1000, async () => "gen-stopped");
  const abort = new AbortController();
  const stopped = expect(run(request(abort.signal))).rejects.toThrow("Inference stopped");
  await started.promise;
  abort.abort();
  await stopped;
  await vi.waitFor(() => expect(store.used(m)).toBe(1000));
  headers.resolve(new Response("late", { headers: { "x-generation-id": "gen-stopped" } }));
  await expect(run(request())).rejects.toThrow("Model unavailable");
  expect(store.secret("inference_pending")).toBeNull();
  expect(store.used(m)).toBe(1000);
  expect(calls).toHaveLength(1);
});

it("settles once when stopped headers arrive during receipt lookup", async () => {
  const started = Promise.withResolvers<void>();
  const headers = Promise.withResolvers<Response>();
  const looking = Promise.withResolvers<void>();
  const cost = Promise.withResolvers<Response>();

  const { boot, store, calls, data } = fixture(
    () => {
      started.resolve();

      return headers.promise;
    },
    () => {
      looking.resolve();

      return cost.promise;
    },
  );

  const abort = new AbortController();
  const run = boot(1000, async () => "gen-stopped");
  const stopped = expect(run(request(abort.signal))).rejects.toThrow("Inference stopped");
  await started.promise;
  abort.abort();
  await stopped;
  await looking.promise;
  headers.resolve(new Response("late", { headers: { "x-generation-id": "gen-stopped" } }));
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  cost.resolve(Response.json({ data: { ...data, id: "gen-stopped", cancelled: true } }));
  await vi.waitFor(() => expect(store.used(m)).toBe(1000));
  expect(store.secret("inference_pending")).toBeNull();
  expect(calls).toHaveLength(1);
});

it("retains a reviewed reservation across a new turn and deletion", () => {
  const store = makeStore(memorySql(), testCipher());
  const saved = JSON.stringify({ key: "old", generation: "gen-reviewed", month: m, sequence: 1 });
  store.setSecret("inference_review", saved);
  store.setSecret("inference_sequence", "1");
  const next = JSON.stringify({ key: "new", generation: "gen-other", month: m, sequence: 2 });
  expect(store.reserveInference(next)).toBe(2);
  expect(store.settle(next, m, 100, "new")).toBe(true);
  store.deleteUserData(m, 1);
  expect(store.secret("inference_review")).toBe(saved);
  expect(store.used(m)).toBe(100);
});

it("preserves an unknown dispatch through deletion and rollover without restoring old usage", async () => {
  const sql = memorySql();
  const store = makeStore(sql, testCipher());
  const prior = "2025-11";
  const saved = JSON.stringify({ key: "lost", month: prior, generation: null, sequence: 1 });
  store.reserveInference(saved);
  store.deleteUserData("2025-12", 2);
  store.finishErasure(2);
  const restored = makeStore(sql, testCipher());
  let generation: string | null = null;
  const sends = vi.fn(async () => new Response());

  const reconcile = router({
    store: restored,
    cap: 1e9,
    background: () => {},
    send: sends,
    cancel: async () => {},
    receipt: async () => generation,
    lookup: async (id) =>
      Response.json({
        data: {
          id,
          is_byok: true,
          total_cost: 0,
          upstream_inference_cost: 0.002,
          cancelled: true,
          finish_reason: null,
        },
      }),
  }).recoverIdle;

  await expect(Effect.runPromise(reconcile)).rejects.toThrow("Missing generation");
  expect(restored.secret("inference_pending")).toEqual(
    JSON.stringify({
      key: "lost",
      month: prior,
      generation: null,
      sequence: 1,
      deadline: billingDate + 1_800_000,
    }),
  );
  generation = "gen-recovered";
  await Effect.runPromise(reconcile);
  await Effect.runPromise(reconcile);
  expect(restored.secret("inference_pending")).toBeNull();
  expect(restored.used(prior)).toBe(0);
  expect(sends).not.toHaveBeenCalled();
});

it("keeps uncertain gateway errors reserved", async () => {
  const { calls, boot } = fixture(() => new Response(null, { status: 502 }));
  await expect(boot()(request())).rejects.toThrow("Missing generation");
  await expect(boot()(request())).rejects.toThrow("Missing generation");
  expect(calls).toHaveLength(1);
});

it("releases only a confirmed routing failure on 503", async () => {
  const offline = fixture(() =>
    Response.json(
      { error: { code: 503, message: "No providers available for this model" } },
      { status: 503 },
    ),
  );

  expect((await offline.boot()(request())).status).toBe(503);
  expect(offline.store.secret("inference_pending")).toBeNull();

  const uncertain = fixture(() =>
    Response.json({ error: { code: 503, message: "Service unavailable" } }, { status: 503 }),
  );

  await expect(uncertain.boot()(request())).rejects.toThrow("Missing generation");
  expect(uncertain.store.secret("inference_pending")).not.toBeNull();
});

it("settles upstream spend before a concurrent continuation checks the account cap", async () => {
  const { store, calls, boot } = fixture();
  const run = boot(1000);
  const response = await run(request());
  const next = expect(run(request())).rejects.toThrow("Model unavailable");
  expect(await response.text()).toBe("stream");
  await next;
  expect(calls).toHaveLength(1);
  expect(store.used(m)).toBe(1000);
});

it("keeps a headerless SSE stream intact and fails closed when the generation is missing", async () => {
  const frame = 'data: {"type":"message_start","message":{"id":"gen-stream"}}\r\n\r\n';
  const { boot, store } = fixture(() => new Response(frame));
  expect(await (await boot()(request())).text()).toBe(frame);
  await vi.waitFor(() => expect(store.used(m)).toBe(1000));
  const lost = fixture(() => new Response("data: {}\n\n"));
  await expect(lost.boot()(request())).rejects.toThrow("Missing generation");
  await expect(lost.boot()(request())).rejects.toThrow("Missing generation");
  expect(lost.calls).toHaveLength(1);
  await expect(
    lost.boot(1000, async (key) => (key === lost.calls[0] ? "gen-recovered" : null))(request()),
  ).rejects.toThrow("Model unavailable");
  expect(lost.store.used(m)).toBe(1000);
});

it("keeps dispatch numbers ahead of an unresolved grant recovered after erasure", () => {
  const store = makeStore(memorySql(), testCipher());
  const previous = store.reserveInference("before");
  store.deleteUserData(m, 2);
  store.finishErasure(2);
  store.rejectInference("before");
  expect(store.reserveInference("after")).toBeGreaterThan(previous);
});

it("retains a deletion fence until the matching SDK erasure completes", () => {
  const sql = memorySql();
  const store = makeStore(sql, testCipher());
  store.append({ role: "user", content: "archived" });
  store.archiveHistory();
  store.append({
    role: "assistant",
    content: [{ type: "thinking", signature: "signed", thinking: "current" }],
  });
  const saved = sql.exec("SELECT json FROM messages");
  expect(store.thread().rows).toEqual(saved.map((row) => row.json));
  expect(sql.exec("SELECT json FROM messages")).toEqual(saved);
  store.deleteUserData(m, 2);
  const restored = makeStore(sql, testCipher());
  restored.finishErasure(1);
  expect(() => restored.thread()).toThrow("History deletion pending");
  restored.finishErasure(2);
  expect(restored.thread()).toEqual({ first: 0, generation: 2, rows: [] });
});

it("keeps unresolved charges across cancellation, erasure and eviction, then pays once", async () => {
  const { store, calls, data, boot, start, cancelled } = fixture();
  data.finish_reason = "";
  const abort = new AbortController();
  const response = await boot()(request(abort.signal));
  abort.abort();
  await expect(response.text()).rejects.toThrow("Inference stopped");
  expect(cancelled).toEqual(calls);
  store.deleteUserData(m);
  store.setToken({ token: "return", envelope: "enc:return" });

  const unresolved = Effect.gen(function* () {
    const pending = yield* Effect.forkChild(Effect.flip(start().reconcile));
    yield* TestClock.adjust(10_250);

    return yield* Fiber.join(pending);
  }).pipe(Effect.provide(TestClock.layer()));

  expect((await Effect.runPromise(unresolved)).message).toBe("Unresolved usage");
  expect(store.secret("inference_pending")).not.toBeNull();

  data.cancelled = true;
  data.is_byok = false;
  await expect(boot()(request())).rejects.toThrow();
  expect(calls).toHaveLength(1);
  data.is_byok = true;
  data.total_cost = 0.001;
  await expect(boot(1500)(request())).rejects.toThrow("Model unavailable");
  await expect(boot(1500)(request())).rejects.toThrow("Model unavailable");
  expect(store.used(m)).toBe(1500);
  expect(calls).toHaveLength(1);
});
