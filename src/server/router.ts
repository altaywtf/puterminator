import { Effect, Option, Predicate, Redacted, Schema, Semaphore } from "effect";
import type { AppConfig } from "./config";
import { CREDIT_TOKENS } from "../shared/contract";
import { blockedBy } from "./credits";
import { inferenceRun } from "./inference-machine";
import { month } from "./store";
import type { Store } from "./store";
import type { Snapshot } from "./sdk";

const pending = "inference_pending";
const money = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const generation = Schema.String.check(Schema.isPattern(/^gen-[a-zA-Z0-9_-]+$/));

const receipt = Schema.decodeUnknownSync(Schema.Struct({
  data: Schema.Struct({
    id: generation,
    is_byok: Schema.Literal(true),
    total_cost: money,
    upstream_inference_cost: money,
    cancelled: Schema.Boolean,
    finish_reason: Schema.NullOr(Schema.String),
  }),
}));

const reservation = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  key: Schema.String, month: Schema.String, generation: Schema.NullOr(generation),
})));

const bodyOf = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const start = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  type: Schema.Literal("message_start"), message: Schema.Struct({ id: generation }),
})));

const generationID = async (response: Response) => {
  const header = response.headers.get("x-generation-id");

  if (Schema.is(generation)(header)) return header;
  const reader = response.clone().body?.getReader();

  if (!reader) throw new Error("Missing generation");
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (buffer.length < 65_536) {
      const part = await reader.read();

      if (part.done) break;
      buffer += decoder.decode(part.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const event = start(line.slice(5).trim());

        if (Option.isSome(event)) return event.value.message.id;
        throw new Error("Missing generation");
      }
    }

    throw new Error("Missing generation");
  } finally {
    void reader.cancel().catch(() => undefined);
  }
};

export const gateway = ({ routerKey, devUpstream }: Pick<AppConfig, "routerKey" | "devUpstream">) => {
  if (!routerKey && !devUpstream) return null;
  const base = devUpstream ?? "https://openrouter.ai/api";

  const call = (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers);

    if (routerKey && !devUpstream) headers.set("authorization", `Bearer ${Redacted.value(routerKey)}`);

    return fetch(`${base}/v1/${path}`, { ...init, headers, redirect: "manual" });
  };

  return {
    messages: (body: string, signal: AbortSignal) => call("messages", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body,
      signal,
    }),
    lookup: (id: string) => call(`generation?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(5000) }),
  };
};

type Options = {
  readonly store: Store;
  readonly budget: number;
  readonly cap: () => number;
  readonly pool: (m: string, tokens: number) => Promise<number>;
  readonly lookup: (id: string) => Promise<Response>;
  readonly receipt: (key: string) => Promise<string | null>;
  readonly send: (key: string, body: string, snapshot: Snapshot, sequence: number) => Promise<Response>;
  readonly cancel: (key: string) => Promise<void>;
};

export const router = (options: Options) => {
  const { store } = options;
  const lock = Semaphore.makeUnsafe(1);

  const reconcile = async (key?: string) => {
    const saved = store.secret(pending);

    if (saved === null) return;
    const record = reservation(saved);

    if (key && key !== record.key) return;

    const id = record.generation ?? await options.receipt(record.key);

    if (!Schema.is(generation)(id)) throw new Error("Missing generation");
    const response = await options.lookup(id);

    if (!response.ok) throw new Error("Generation unavailable");
    const { data } = receipt(await response.json());

    if (data.id !== id || (!data.cancelled && !data.finish_reason)) throw new Error("Unresolved usage");
    const tokens = Math.ceil((data.total_cost + data.upstream_inference_cost) * 100 * CREDIT_TOKENS);

    if (!Number.isSafeInteger(tokens)) throw new Error("Invalid cost");

    if (store.settle(saved, record.month, tokens)) await options.pool(record.month, store.used(record.month));
  };

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (request.method !== "POST" || url.origin !== "https://api.anthropic.com" || url.pathname !== "/v1/messages") throw new Error("Unexpected model request");
    const body = bodyOf(await request.text());

    if (!Predicate.isString(body.model) || !body.model.startsWith("claude-") || body.stream !== true) throw new Error("Unexpected model");
    const { fallbacks: _fallbacks, ...params } = body;

    const payload = JSON.stringify({
      ...params,
      model: `anthropic/${body.model.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`,
      provider: { only: ["anthropic"], allow_fallbacks: false, data_collection: "deny", zdr: true },
    });

    const key = `grant-${crypto.randomUUID()}`;
    const stop = new AbortController();
    const signal = AbortSignal.any([request.signal, stop.signal]);
    const snapshot = store.thread();
    const reply = Promise.withResolvers<Response>();
    const end = Promise.withResolvers<void>();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let saved = "";
    let sequence = 0;
    let m = "";

    const reserve = async () => {
      signal.throwIfAborted();
      m = month(Date.now());
      const used = store.used(m);
      const pool = await options.pool(m, used);
      const now = Date.now();
      signal.throwIfAborted();

      if (month(now) !== m || !Number.isFinite(pool) || pool < used || store.secret(pending) || !store.token() ||
        snapshot.generation !== Number(store.secret("session_gen") ?? 0) ||
        blockedBy({ now, used, cap: options.cap(), pool, budget: options.budget })) throw new Error("Model unavailable");
      saved = JSON.stringify({ key, month: m, generation: null });
      sequence = store.reserveInference(saved);
    };

    const dispatch = async () => {
      if (signal.aborted) {
        store.rejectInference(saved);
        signal.throwIfAborted();
      }

      const response = await options.send(key, payload, snapshot, sequence);

      if ([400, 401, 402, 403, 429].includes(response.status) && !response.headers.has("x-generation-id") &&
        !response.headers.get("content-type")?.includes("text/event-stream")) {
        store.rejectInference(saved);
        throw new Error("Inference rejected");
      }

      const id = await generationID(response);

      if (store.secret(pending) !== saved) throw new Error("Stale generation");
      store.setSecret(pending, JSON.stringify({ key, month: m, generation: id }));
      signal.throwIfAborted();

      if (!response.ok || !response.body) throw new Error("Inference failed");
      const reader = response.body.getReader();

      reply.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) { stream = controller; },
        async pull(controller) {
          try {
            const part = await reader.read();

            if (!part.done) return controller.enqueue(part.value);
            end.resolve();
          } catch (cause) {
            end.reject(cause);
          }
        },
        cancel() {
          stream = undefined;
          stop.abort();
          end.resolve();
        },
      }), { headers: { "content-type": "text/event-stream" } }));
      await end.promise;
    };

    const run = inferenceRun(reconcile, {
      signal, reserve, dispatch,
      cancel: async () => {
        end.resolve();
        await options.cancel(key);
      },
      settle: () => reconcile(key),
    });

    void Effect.runPromise(lock.withPermits(1)(run)).then(
      () => stream?.close(),
      (cause: unknown) => {
        reply.reject(cause);
        stream?.error(cause);
      },
    );

    return reply.promise;
  };

  return { fetch: transport, reconcile: () => Effect.runPromise(lock.withPermits(1)(inferenceRun(reconcile))) };
};
