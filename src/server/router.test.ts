import { expect, it, vi } from "vitest";
import { router } from "./router";
import { makeStore, month } from "./store";
import { memorySql } from "./testing/sqlite";

const m = month(Date.now());

const request = (signal?: AbortSignal) =>
  new Request("https://openrouter.ai/api/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model: "claude-sonnet-5-5", stream: true, fallbacks: "default", messages: [] }),
    signal: signal ?? null,
  });

const fixture = (reply?: () => Response | Promise<Response>, lookup?: (id: string) => Promise<Response>, ledger = makeStore(memorySql())) => {
  const user = crypto.randomUUID();
  const sql = memorySql();
  const store = makeStore(sql);
  store.setToken("synthetic");
  const calls: Array<string> = [];
  const checks: Array<number> = [];
  const cancelled: Array<string> = [];
  const data = { is_byok: true, upstream_inference_cost: 0.002, total_cost: 0, cancelled: false, finish_reason: "stop" };

  const boot = (budget = 1e9, receipt: (key: string) => Promise<string | null> = async () => null) =>
    router({
      store: makeStore(sql),
      budget,
      cap: () => 1e8,
      background: (task) => {
        void task;
      },
      pool: async (period, tokens, hold) => {
        checks.push(tokens);

        return ledger.poolReport(period, user, tokens, hold);
      },
      send: async (key, body) => {
        expect(store.secret("inference_pending")).toContain(key);
        expect(body).toContain('"allow_fallbacks":false');
        expect(body).not.toContain('"fallbacks":');
        calls.push(key);

        return reply?.() ?? new Response("stream", { headers: { "x-generation-id": `gen-${calls.length}` } });
      },
      lookup: lookup ?? (async (id) => Response.json({ data: { id, ...data } })),
      receipt,
      cancel: async (id) => {
        cancelled.push(id);
      },
    }).fetch;

  return { store, calls, checks, data, boot, cancelled };
};

it.each([400, 401, 402, 403, 404, 429])("releases a rejected request (%i) without replay", async (status) => {
  const { store, calls, boot } = fixture(() => new Response(null, { status }));
  await expect(boot()(request())).rejects.toThrow("Inference rejected");
  expect(store.secret("inference_pending")).toBeNull();
  await expect(boot()(request())).rejects.toThrow("Inference rejected");
  expect(calls).toHaveLength(2);
  expect(store.used(m)).toBe(0);
});

it("reserves shared capacity until a cancelled receipt becomes final", async () => {
  const ledger = makeStore(memorySql());
  const ready = Promise.withResolvers<Response>();
  const first = fixture(undefined, () => ready.promise, ledger);
  const second = fixture(undefined, undefined, ledger);
  const abort = new AbortController();
  const response = await first.boot(1000)(request(abort.signal));
  abort.abort();
  await expect(response.text()).rejects.toThrow();
  expect(first.store.used(m)).toBe(0);
  await expect(second.boot(1000)(request())).rejects.toThrow("Model unavailable");
  expect(second.calls).toHaveLength(0);
  ready.resolve(Response.json({ data: { id: "gen-1", ...first.data, cancelled: true } }));
  await vi.waitFor(() => expect(first.store.used(m)).toBe(1000));
  expect(ledger.poolReport(m, "observer", 0)).toBe(1000);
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

    if (lookups === 2) return Response.json({ data: { id, is_byok: true, total_cost: 0, upstream_inference_cost: null, cancelled: null, finish_reason: null } });

    return Response.json({ data: { id, is_byok: true, total_cost: 0, upstream_inference_cost: 0.002, cancelled: null, finish_reason: "stop" } });
  });

  expect(await (await boot()(request())).text()).toBe("stream");
  await vi.waitFor(() => expect(store.used(m)).toBe(1000), { timeout: 2000 });
  expect(calls).toHaveLength(1);
  expect(lookups).toBe(3);
});

it("settles a stopped request without another user turn", async () => {
  const { boot, store, checks, data } = fixture();
  data.cancelled = true;
  const abort = new AbortController();
  const response = await boot()(request(abort.signal));
  abort.abort();
  await expect(response.text()).rejects.toThrow();
  await vi.waitFor(() => expect(store.used(m)).toBe(1000));
  expect(checks.at(-1)).toBe(1000);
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

it("keeps uncertain gateway errors reserved", async () => {
  const { calls, boot } = fixture(() => new Response(null, { status: 502 }));
  await expect(boot()(request())).rejects.toThrow("Missing generation");
  await expect(boot()(request())).rejects.toThrow("Missing generation");
  expect(calls).toHaveLength(1);
});

it("releases only a confirmed routing failure on 503", async () => {
  const offline = fixture(() => Response.json({ error: { code: 503, message: "No providers available for this model" } }, { status: 503 }));
  await expect(offline.boot()(request())).rejects.toThrow("Inference rejected");
  expect(offline.store.secret("inference_pending")).toBeNull();
  const uncertain = fixture(() => Response.json({ error: { code: 503, message: "Service unavailable" } }, { status: 503 }));
  await expect(uncertain.boot()(request())).rejects.toThrow("Missing generation");
  expect(uncertain.store.secret("inference_pending")).not.toBeNull();
});

it("settles upstream spend before a concurrent continuation checks the shared pool", async () => {
  const { store, calls, checks, boot } = fixture();
  const run = boot(1000);
  const response = await run(request());
  const next = expect(run(request())).rejects.toThrow("Model unavailable");
  expect(await response.text()).toBe("stream");
  await next;
  expect(calls).toHaveLength(1);
  expect(checks).toEqual([0, 1000, 1000, 1000]);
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
  await expect(lost.boot(1000, async (key) => (key === lost.calls[0] ? "gen-recovered" : null))(request())).rejects.toThrow("Model unavailable");
  expect(lost.store.used(m)).toBe(1000);
});

it("retains a deletion fence until the matching SDK erasure completes", () => {
  const sql = memorySql();
  const store = makeStore(sql);
  store.append({ role: "user", content: "archived" });
  store.archiveHistory();
  store.append({ role: "assistant", content: [{ type: "thinking", signature: "signed", thinking: "current" }] });
  const saved = sql.exec("SELECT json FROM messages");
  expect(store.thread().rows).toEqual(saved.map((row) => row.json));
  expect(sql.exec("SELECT json FROM messages")).toEqual(saved);
  store.deleteUserData(m, 2);
  const restored = makeStore(sql);
  restored.finishErasure(1);
  expect(() => restored.thread()).toThrow("History deletion pending");
  restored.finishErasure(2);
  expect(restored.thread()).toEqual({ first: 0, generation: 2, rows: [] });
});

it("keeps unresolved charges across cancellation, erasure and eviction, then pays once", async () => {
  const { store, calls, data, boot, cancelled } = fixture();
  data.finish_reason = "";
  const abort = new AbortController();
  const response = await boot()(request(abort.signal));
  abort.abort();
  await expect(response.text()).rejects.toThrow("Inference stopped");
  expect(cancelled).toEqual(calls);
  store.deleteUserData(m);
  store.setToken("return");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  try {
    const pending = expect(boot()(request())).rejects.toThrow("Unresolved usage");
    await vi.advanceTimersByTimeAsync(18_000);
    await pending;
  } finally {
    vi.useRealTimers();
  }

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
