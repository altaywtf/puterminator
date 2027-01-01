import { Data, Effect, Option, Result, Schedule, Schema, Semaphore } from "effect";
import { CREDIT_TOKENS } from "../../shared/contract";
import { blockedBy } from "./credits";
import { InferenceFailed, inferenceRun } from "./inference-machine";
import { OLLAMA_MODEL } from "./ollama";
import { month } from "../store";
import type { Store } from "../store";
import type { Snapshot } from "./sdk";

const pending = "inference_pending";
export const RECEIPT_GRACE_MS = 30 * 60_000;
const money = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const generation = Schema.String.check(Schema.isPattern(/^gen-[a-zA-Z0-9_-]+$/));

const receipt = Schema.decodeUnknownSync(
  Schema.Struct({
    data: Schema.Struct({
      id: generation,
      is_byok: Schema.Literal(true),
      total_cost: money,
      upstream_inference_cost: Schema.NullOr(money),
      cancelled: Schema.NullOr(Schema.Boolean),
      finish_reason: Schema.NullOr(Schema.String),
    }),
  }),
);

const reservation = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      key: Schema.String,
      month: Schema.String,
      generation: Schema.NullOr(generation),
      prepared: Schema.optionalKey(Schema.Boolean),
      sequence: Schema.optionalKey(Schema.Int),
      deadline: Schema.optionalKey(Schema.Int),
    }),
  ),
);

const bodyOf = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const subtitleFormat = Schema.is(
  Schema.Struct({
    format: Schema.Struct({ type: Schema.Literal("json_schema"), schema: Schema.JsonObject }),
  }),
);

const start = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("ping") }),
      Schema.Struct({
        type: Schema.Literal("message_start"),
        message: Schema.Struct({ id: generation }),
      }),
    ]),
  ),
);

export const generationID = async (response: Response) => {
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

        if (Option.isNone(event)) throw new Error("Missing generation");

        if (event.value.type === "message_start") return event.value.message.id;
      }
    }

    throw new Error("Missing generation");
  } finally {
    void reader.cancel().catch(() => undefined);
  }
};

const noProvider = Schema.is(
  Schema.Struct({
    error: Schema.Struct({
      code: Schema.Literal(503),
      message: Schema.String.check(
        Schema.isPattern(/^no (?:available )?(?:providers|endpoints) (?:available|found)/i),
      ),
    }),
  }),
);

export const rejected = async (response: Response) => {
  if (
    response.headers.has("x-generation-id") ||
    response.headers.get("content-type")?.includes("text/event-stream")
  )
    return false;

  if (response.status === 503)
    return noProvider(
      await response
        .clone()
        .json()
        .catch(() => null),
    );

  return [400, 401, 402, 403, 404, 429].includes(response.status);
};

export const fakeGateway = (base: string) => {
  const call = (path: string, init: RequestInit) =>
    fetch(`${base}/v1/${path}`, { ...init, redirect: "manual" });

  return {
    messages: (body: string, signal: AbortSignal) =>
      call("messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
      }),
    lookup: (id: string, signal: AbortSignal) =>
      call(`generation?id=${encodeURIComponent(id)}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      }),
  };
};

type Options = {
  readonly scheduleRecovery?: () => Promise<void>;
  readonly store: Store;
  readonly cap: number;
  readonly background: (task: Promise<void>) => void;
  readonly settled?: () => Promise<void>;
  readonly lookup?: (id: string, signal: AbortSignal) => Promise<Response>;
  readonly ollamaUsage?: (key: string) => Promise<number | null>;
  readonly receipt: (key: string, sequence?: number) => Promise<string | null>;
  readonly send: (
    key: string,
    body: string,
    snapshot: Snapshot,
    sequence: number,
  ) => Promise<Response>;
  readonly cancel: (key: string) => Promise<void>;
};

class ReceiptPending extends Data.TaggedError("ReceiptPending")<{
  message: string;
  cause?: unknown;
}> {}

const failed = (cause: unknown) =>
  new InferenceFailed({
    message: cause instanceof Error ? cause.message : "Inference failed",
    cause,
  });

const delays = [150, 600, 1500, 3000, 5000];

const retryReceipt = Schedule.recurs(delays.length).pipe(
  Schedule.addDelay(({ attempt }) => Effect.succeed(delays[attempt - 1] ?? 0)),
);

export const finalCost = (
  id: string,
  lookup: Options["lookup"],
  key?: string,
  ollamaUsage?: Options["ollamaUsage"],
) =>
  Effect.gen(function* () {
    if (id.startsWith("gen-ollama-")) {
      if (!key || id !== `gen-ollama-${key}` || !ollamaUsage)
        return yield* new InferenceFailed({ message: "Wrong Ollama grant" });

      const units = yield* Effect.tryPromise({
        try: () => ollamaUsage(key),
        catch: (cause) => new ReceiptPending({ message: "Ollama receipt unavailable", cause }),
      });

      if (units === null) return yield* new ReceiptPending({ message: "Missing Ollama usage" });

      if (!Number.isSafeInteger(units) || units <= 0)
        return yield* new InferenceFailed({ message: "Invalid Ollama usage" });

      return units;
    }

    if (!lookup)
      return yield* new InferenceFailed({ message: "Legacy generation requires receipt review" });

    const response = yield* Effect.tryPromise({
      try: (signal) => lookup(id, signal),
      catch: (cause) => new ReceiptPending({ message: "Unresolved usage", cause }),
    });

    if ([404, 429, 502, 503, 504].includes(response.status))
      return yield* new ReceiptPending({ message: "Unresolved usage" });

    if (!response.ok) {
      yield* Effect.logWarning(`inference receipt HTTP ${response.status}`);

      return yield* new InferenceFailed({ message: "Generation unavailable" });
    }

    const { data } = yield* Effect.tryPromise(async () => receipt(await response.json()));

    if (data.id !== id) return yield* new InferenceFailed({ message: "Wrong generation" });

    if ((!data.cancelled && !data.finish_reason) || data.upstream_inference_cost === null)
      return yield* new ReceiptPending({ message: "Unresolved usage" });

    const tokens = Math.ceil(
      (data.total_cost + data.upstream_inference_cost) * 100 * CREDIT_TOKENS,
    );

    if (!Number.isSafeInteger(tokens))
      return yield* new InferenceFailed({ message: "Invalid cost" });

    return tokens;
  }).pipe(
    Effect.retry({ schedule: retryReceipt, while: (error) => error instanceof ReceiptPending }),
    Effect.timeout(18_000),
  );

export const router = (options: Options) => {
  const { store } = options;
  const lock = Semaphore.makeUnsafe(1);

  const release = (saved: string) => store.rejectInference(saved);

  const evidence = Effect.fnUntraced(function* (record: ReturnType<typeof reservation>) {
    const id =
      record.generation ??
      (yield* Effect.tryPromise(() => options.receipt(record.key, record.sequence)));

    if (id === "unused") return null;

    if (!Schema.is(generation)(id))
      return yield* new InferenceFailed({ message: "Missing generation" });

    return yield* finalCost(id, options.lookup, record.key, options.ollamaUsage);
  });

  const reconcile = Effect.fnUntraced(function* (
    key?: string,
    stopped?: Effect.Effect<never, DOMException>,
  ) {
    const saved = store.secret(pending);

    if (saved === null) return;
    const record = yield* Effect.try(() => reservation(saved));

    if (key && key !== record.key) return;

    if (record.prepared) return yield* Effect.sync(() => release(saved));
    const observed = Date.now();
    const cost = evidence(record);
    const result = yield* Effect.result(stopped ? Effect.raceFirst(cost, stopped) : cost);

    if (store.secret(pending) !== saved) return;

    if (Result.isFailure(result)) {
      if (result.failure instanceof DOMException && result.failure.name === "AbortError")
        return yield* Effect.fail(result.failure);

      if (record.deadline === undefined) {
        if (options.scheduleRecovery) yield* Effect.tryPromise(options.scheduleRecovery);

        if (store.secret(pending) === saved)
          store.setSecret(
            pending,
            JSON.stringify({ ...record, deadline: observed + RECEIPT_GRACE_MS }),
          );
      }

      if (record.deadline === undefined || observed < record.deadline)
        return yield* Effect.fail(result.failure);

      if (!store.absorbInference(saved, record.key, observed)) return;
      yield* Effect.logWarning("inference usage absorbed after final receipt check");
    } else if (result.success === null) {
      release(saved);
    } else if (!store.settle(saved, record.month, result.success, record.key)) return;

    if (options.settled) yield* Effect.tryPromise(options.settled);
  });

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (request.method !== "POST" || url.href !== "https://ollama.com/v1/messages")
      throw new Error("Unexpected model request");
    const body = bodyOf(await request.text());

    const chat = Array.isArray(body.tools);
    const structured = subtitleFormat(body.output_config);

    if (body.model !== OLLAMA_MODEL || chat === structured || body.stream !== true)
      throw new Error("Unexpected model request");
    const { fallbacks: _fallbacks, ...params } = body;

    const payload = JSON.stringify(params);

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
    let deadline = 0;

    const reserve = async () => {
      signal.throwIfAborted();
      deadline = Date.now() + RECEIPT_GRACE_MS;
      await options.scheduleRecovery?.();
      signal.throwIfAborted();
      m = month(Date.now());
      const used = store.used(m);
      saved = JSON.stringify({ key, month: m, generation: null, prepared: true });
      sequence = store.reserveInference(saved);
      const now = Date.now();

      if (
        signal.aborted ||
        month(now) !== m ||
        store.secret(pending) !== saved ||
        !store.token() ||
        snapshot.generation !== Number(store.secret("session_gen") ?? 0) ||
        blockedBy({ now, used, cap: options.cap })
      ) {
        release(saved);
        throw new Error("Model unavailable");
      }
    };

    const dispatch = async () => {
      if (signal.aborted) {
        release(saved);
        signal.throwIfAborted();
      }

      saved = JSON.stringify({ key, month: m, generation: null, sequence, deadline });
      store.setSecret(pending, saved);
      const response = await options.send(key, payload, snapshot, sequence);

      if (await rejected(response)) {
        release(saved);
        reply.resolve(response);

        return;
      }

      const id = await generationID(response);

      if (signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        signal.throwIfAborted();
      }

      if (store.secret(pending) !== saved) throw new Error("Stale generation");
      store.setSecret(
        pending,
        JSON.stringify({ key, month: m, generation: id, sequence, deadline }),
      );

      if (!response.ok || !response.body) throw new Error("Inference failed");
      const reader = response.body.getReader();
      signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), {
        once: true,
      });

      reply.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
            },
            async pull(controller) {
              try {
                const part = await reader.read();

                if (signal.aborted) return;

                if (!part.done) return controller.enqueue(part.value);
                controller.close();
                stream = undefined;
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
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
      );
      await end.promise;
    };

    const stopped = Effect.callback<never, DOMException>((resume) => {
      const abort = () => resume(Effect.fail(new DOMException("Inference stopped", "AbortError")));

      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });

      return Effect.sync(() => signal.removeEventListener("abort", abort));
    });

    const run = inferenceRun(reconcile(undefined, stopped), {
      signal,
      reserve: Effect.tryPromise({ try: reserve, catch: failed }),
      dispatch: Effect.tryPromise({ try: dispatch, catch: failed }),
      cancel: Effect.tryPromise(async () => {
        const error = new DOMException("Inference stopped", "AbortError");
        reply.reject(error);
        stream?.error(error);
        stream = undefined;
        end.resolve();
        await options.cancel(key);
      }),
      settle: reconcile(key),
    });

    options.background(
      Effect.runPromise(lock.withPermits(1)(run)).catch((cause: unknown) => {
        reply.reject(cause);
        stream?.error(cause);
      }),
    );

    return reply.promise;
  };

  const recovery = inferenceRun(reconcile());

  return {
    fetch: transport,
    reconcile: lock.withPermits(1)(recovery),
    recoverIdle: lock.withPermitsIfAvailable(1)(recovery).pipe(Effect.asVoid),
  };
};
