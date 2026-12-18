import { expect, it } from "vitest";
import { router } from "./router";
import { makeStore, month } from "./store";
import { memorySql } from "./testing/sqlite";

const m = month(Date.now());

const request = (signal?: AbortSignal) => new Request("https://api.anthropic.com/v1/messages", {
  method: "POST",
  body: JSON.stringify({ model: "claude-sonnet-5-5", stream: true, fallbacks: "default", messages: [] }),
  signal: signal ?? null,
});

const fixture = (reply?: () => Response) => {
  const sql = memorySql();
  const store = makeStore(sql);
  store.setToken("synthetic");
  const calls: Array<string> = [];
  const checks: Array<number> = [];
  const cancelled: Array<string> = [];
  const data = { is_byok: true, upstream_inference_cost: 0.002, total_cost: 0, cancelled: false, finish_reason: "stop" };

  const boot = (budget = 1e9, receipt: (key: string) => Promise<string | null> = async () => null) => router({
    store: makeStore(sql),
    budget,
    cap: () => 1e8,
    pool: async (_, tokens) => {
      checks.push(tokens);

      return tokens;
    },
    send: async (key, body) => {
      expect(store.secret("inference_pending")).toContain(key);
      expect(body).toContain('"allow_fallbacks":false');
      expect(body).not.toContain('"fallbacks":');
      calls.push(key);

      return reply?.() ?? new Response("stream", { headers: { "x-generation-id": `gen-${calls.length}` } });
    },
    lookup: async (id) => Response.json({ data: { id, ...data } }),
    receipt,
    cancel: async (id) => { cancelled.push(id); },
  }).fetch;

  return { store, calls, checks, data, boot, cancelled };
};

it.each([400, 401, 402, 403, 429])("releases a rejected request (%i) without replay", async (status) => {
  const { store, calls, boot } = fixture(() => new Response(null, { status }));
  await expect(boot()(request())).rejects.toThrow("Inference rejected");
  expect(store.secret("inference_pending")).toBeNull();
  await expect(boot()(request())).rejects.toThrow("Inference rejected");
  expect(calls).toHaveLength(2);
  expect(store.used(m)).toBe(0);
});

it("keeps uncertain gateway errors reserved", async () => {
  const { calls, boot } = fixture(() => new Response(null, { status: 502 }));
  await expect(boot()(request())).rejects.toThrow("Missing generation");
  await expect(boot()(request())).rejects.toThrow("Missing generation");
  expect(calls).toHaveLength(1);
});

it("settles upstream spend before a concurrent continuation checks the shared pool", async () => {
  const { store, calls, checks, boot } = fixture();
  const run = boot(1000);
  const response = await run(request());
  const next = expect(run(request())).rejects.toThrow("Model unavailable");
  expect(await response.text()).toBe("stream");
  await next;
  expect(calls).toHaveLength(1);
  expect(checks).toEqual([0, 1000, 1000]);
  expect(store.used(m)).toBe(1000);
});

it("keeps a headerless SSE stream intact and fails closed when the generation is missing", async () => {
  const frame = 'data: {"type":"message_start","message":{"id":"gen-stream"}}\r\n\r\n';
  const { boot, store } = fixture(() => new Response(frame));
  expect(await (await boot()(request())).text()).toBe(frame);
  expect(store.used(m)).toBe(1000);
  const lost = fixture(() => new Response("data: {}\n\n"));
  await expect(lost.boot()(request())).rejects.toThrow("Missing generation");
  await expect(lost.boot()(request())).rejects.toThrow("Missing generation");
  expect(lost.calls).toHaveLength(1);
  await expect(lost.boot(1000, async (key) => key === lost.calls[0] ? "gen-recovered" : null)(request())).rejects.toThrow("Model unavailable");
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
  const abort = new AbortController();
  const response = await boot()(request(abort.signal));
  abort.abort();
  await expect(response.text()).rejects.toThrow("Inference stopped");
  expect(cancelled).toEqual(calls);
  store.deleteUserData(m);
  store.setToken("return");
  data.finish_reason = "";
  await expect(boot()(request())).rejects.toThrow("Unresolved usage");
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
