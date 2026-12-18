import Anthropic from "@anthropic-ai/sdk";
import type { ClientOptions } from "@anthropic-ai/sdk";
import { BetaMessageStream } from "@anthropic-ai/sdk/lib/BetaMessageStream";
import { AI, tool } from "@opencode/ai";
import { anthropic } from "@opencode/ai/providers";
import type { BetaContentBlock, BetaMessage, BetaMessageParam, BetaUsage } from "@anthropic-ai/sdk/resources/beta/messages";
import { Cause, Context, Effect, Exit, Layer, Match, Option, Predicate, Queue, Redacted, Schema, Stream } from "effect";
import type { JsonSchema } from "effect";
import type { PutioUnauthorized } from "./putio";
import { rateLimitMessage } from "./putio";
import type { PutioError } from "./putio";

export class AnthropicClient extends Context.Service<AnthropicClient, Anthropic>()("puterminator/AnthropicClient") {}

export const anthropicLayer = (opts: { apiKey: Redacted.Redacted<string>; fetch?: typeof fetch | undefined; maxRetries?: number }) =>
  Layer.sync(AnthropicClient, () => {
    const options: ClientOptions = { apiKey: Redacted.value(opts.apiKey), authToken: null, credentials: null };

    if (opts.fetch) options.fetch = opts.fetch;

    if (opts.maxRetries !== undefined) options.maxRetries = opts.maxRetries;

    return new Anthropic(options);
  });

type Usage = Pick<BetaUsage, "input_tokens" | "output_tokens" | "cache_creation_input_tokens" | "cache_read_input_tokens">;

const PRICE_VS_SONNET: ReadonlyArray<readonly [string, number]> = [
  ["claude-haiku", 0.05],
  ["claude-sonnet", 1],
];

const OTHER_MODELS = 2;

const priceVsSonnet = (model: string) => PRICE_VS_SONNET.find(([prefix]) => model.startsWith(prefix))?.[1] ?? OTHER_MODELS;

const weightedTokens = (u: Usage, model: string) =>
  Math.ceil(
    (u.input_tokens + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.05 + u.output_tokens * 5) * priceVsSonnet(model),
  );

const CHARS_PER_TOKEN = 4;

const withStreamedOutput = (u: Usage, streamedChars: number): Usage => ({
  ...u,
  output_tokens: Math.max(u.output_tokens, Math.ceil(streamedChars / CHARS_PER_TOKEN)),
});

type Metered = { readonly usage: Usage; readonly model: string; readonly content: unknown };

export const logUsage = (route: string, m: { readonly model: string; readonly stop_reason: string | null; readonly usage: Usage }) =>
  Effect.logInfo("anthropic usage", {
    route,
    model: m.model,
    stop: m.stop_reason,
    input: m.usage.input_tokens,
    cacheWrite: m.usage.cache_creation_input_tokens ?? 0,
    cacheRead: m.usage.cache_read_input_tokens ?? 0,
    output: m.usage.output_tokens,
  });

/** Pays for one request's weighted tokens as its usage grows. `chargeStreamed` covers a stream that failed before its final usage. */
export const usageMeter = (pay: (tokens: number) => void) => {
  let charged = 0;

  const charge = (m: Metered) => {
    const total = weightedTokens(m.usage, m.model);

    if (total > charged) pay(total - charged);
    charged = Math.max(charged, total);
  };

  return { charge, chargeStreamed: (m: Metered) => charge({ ...m, usage: withStreamedOutput(m.usage, JSON.stringify(m.content).length) }) };
};

const STOP_GRACE_MS = 5000;

export const MAX_STEPS = 8;

const SPEND_LIMIT = /usage limit|spend limit|regain access/i;

export const isSpendLimit = (cause: unknown) =>
  cause instanceof Anthropic.APIError && cause.status !== undefined && cause.status >= 400 && cause.status < 500 && SPEND_LIMIT.test(cause.message);

class AnthropicRateLimited extends Schema.TaggedError<AnthropicRateLimited, { readonly brand: unique symbol }>()("AnthropicRateLimited", {
  retryAfterSec: Schema.NullOr(Schema.Finite),
}) {}

class AnthropicOverloaded extends Schema.TaggedError<AnthropicOverloaded, { readonly brand: unique symbol }>()("AnthropicOverloaded", {}) {}

class AnthropicRejected extends Schema.TaggedError<AnthropicRejected, { readonly brand: unique symbol }>()("AnthropicRejected", {
  status: Schema.Finite,
  message: Schema.String,
}) {}

class AnthropicOutOfBudget extends Schema.TaggedError<AnthropicOutOfBudget, { readonly brand: unique symbol }>()("AnthropicOutOfBudget", {}) {}

class AnthropicUnavailable extends Schema.TaggedError<AnthropicUnavailable, { readonly brand: unique symbol }>()("AnthropicUnavailable", {
  message: Schema.String,
}) {}

export type TurnError = AnthropicRateLimited | AnthropicOverloaded | AnthropicOutOfBudget | AnthropicRejected | AnthropicUnavailable | PutioUnauthorized;

const decodeRetryAfter = Schema.decodeUnknownOption(Schema.FiniteFromString.check(Schema.isGreaterThanOrEqualTo(0)));

const mapAnthropicError = (cause: unknown): TurnError => {
  if (isSpendLimit(cause)) return new AnthropicOutOfBudget({});

  if (cause instanceof Anthropic.APIError && Predicate.isNumber(cause.status)) {
    const status = cause.status;

    if (status === 429) {
      const ra = decodeRetryAfter(cause.headers instanceof Headers ? cause.headers.get("retry-after") : null);

      return new AnthropicRateLimited({ retryAfterSec: Option.getOrNull(ra) });
    }

    if (status === 529) return new AnthropicOverloaded({});

    if (status >= 400 && status < 500) return new AnthropicRejected({ status, message: cause.message });
  }

  return new AnthropicUnavailable({ message: cause instanceof Error ? cause.message : String(cause) });
};

export interface EffectTool<R> {
  /** Phantom, covariant: lets runTurn infer the union of every tool's requirements. */
  readonly _R?: R;
  readonly name: string;
  readonly jsonSchema: JsonSchema.JsonSchema;
  readonly description: string;
  readonly execute: (args: Schema.Json, context: Context.Context<R>, signal: AbortSignal, onFatal: (e: PutioUnauthorized) => void) => Promise<string>;
}

const strictJsonSchema = (schema: Schema.Top): JsonSchema.JsonSchema => {
  const doc = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });

  const root: JsonSchema.JsonSchema =
    doc.schema.type === "object" ? { ...doc.schema } : { type: "object", properties: {}, required: [], additionalProperties: false };

  const problems: Array<string> = [];

  const walk = (node: JsonSchema.JsonSchema, at: string) => {
    for (const k of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "pattern", "$ref"]) {
      if (k in node) problems.push(`${at}: ${k}`);
    }

    if (node.type === "object") {
      if (node.additionalProperties !== false) problems.push(`${at}: additionalProperties not false`);
      const required = new Set(Array.isArray(node.required) ? node.required : []);

      for (const p of Object.keys(Predicate.isObjectOrArray(node.properties) ? node.properties : {})) {
        if (!required.has(p)) problems.push(`${at}.${p}: optional`);
      }
    }

    for (const [k, v] of Object.entries(node)) {
      if (Predicate.isObject(v)) walk(v, `${at}/${k}`);
      else if (Array.isArray(v)) walk(Object.fromEntries(v.entries()), `${at}/${k}`);
    }
  };

  walk(root, "#");

  if (Object.keys(doc.definitions).length > 0) problems.push("#: uses definitions");

  if (problems.length > 0) throw new Error(`not strict-compatible: ${problems.join(", ")}`);

  return root;
};

export const effectTool = <S extends Schema.Codec<unknown, unknown>, R>(def: {
  name: string;
  description: string;
  input: S;
  run: (input: S["Type"]) => Effect.Effect<string, PutioError, R>;
}): EffectTool<R> => {
  const jsonSchema = strictJsonSchema(def.input);

  return {
    name: def.name,
    jsonSchema,
    description: def.description,
    execute: async (input, context, signal, onFatal) => {
      const args = Schema.decodeSync(def.input)(input, { onExcessProperty: "error" });

      const exit = await Effect.runPromiseExit(def.run(args).pipe(Effect.provideContext(context)), { signal });

      if (Exit.isSuccess(exit)) return exit.value;
      const err = Cause.findErrorOption(exit.cause);

      if (Option.isNone(err)) throw new Error(Cause.hasInterrupts(exit.cause) ? "Interrupted." : "Tool crashed.");

      throw new Error(
        Match.valueTags(err.value, {
          PutioUnauthorized: (unauthorized) => {
            onFatal(unauthorized);

            return "put.io sign-in expired.";
          },
          PutioRateLimited: rateLimitMessage,
          PutioFailed: ({ message }) => message,
        }),
      );
    },
  };
};

export type TurnEvent =
  | { readonly type: "partial"; readonly content: ReadonlyArray<BetaContentBlock> }
  | { readonly type: "assistant"; readonly message: BetaMessage }
  | { readonly type: "tool_results"; readonly message: BetaMessageParam }
  | { readonly type: "capped" };

const signedStep = (partialEveryMs: number, emit: (event: TurnEvent) => void, pay?: (tokens: number) => void) => {
  const meter = usageMeter((tokens) => pay?.(tokens));
  let sent = 0;
  const encoder = new TextEncoder();
  let writer: ReadableStreamDefaultController<Uint8Array> | undefined;

  const stream = BetaMessageStream.fromReadableStream(
    new ReadableStream<Uint8Array>({
      start(controller) {
        writer = controller;
      },
    }),
  );

  stream.on("streamEvent", (event, snapshot) => {
    if (event.type === "message_start" || event.type === "message_delta") meter.charge(snapshot);

    if (Date.now() - sent < partialEveryMs) return;
    sent = Date.now();
    emit({ type: "partial", content: snapshot.content });
  });
  const final = stream.finalMessage();
  void final.catch(() => undefined);

  return {
    push: (data: string) => writer?.enqueue(encoder.encode(`${data}\n`)),
    finish: async () => {
      writer?.close();
      const message = await final;
      meter.charge(message);

      return message;
    },
    stop: () => {
      if (stream.currentMessage) meter.chargeStreamed(stream.currentMessage);
      stream.abort();
    },
  };
};

export interface TurnInput<R> {
  readonly model: string;
  readonly system: string;
  readonly messages: ReadonlyArray<BetaMessageParam>;
  readonly tools: ReadonlyArray<EffectTool<R>>;
  readonly partialEveryMs: number;
  /** Weighted tokens as each request streams in, so a stopped or failed turn is still paid for. */
  readonly onUsage?: (weightedTokens: number) => void;
  /** Checked before each follow-up request; false ends the turn with its tool calls unanswered. */
  readonly canContinue?: () => boolean;
}

/**
 * One user turn as a Stream. Interrupting the consumer closes the scope, which aborts the signal
 * Effect.tryPromise hands over, which aborts the runner's HTTP stream and any running tool.
 */
export const runTurn = <R>(input: TurnInput<R>): Stream.Stream<TurnEvent, TurnError, AnthropicClient | R> =>
  Stream.callback<TurnEvent, TurnError, AnthropicClient | R>((queue) =>
    Effect.gen(function* () {
      const client = yield* AnthropicClient;
      const context = yield* Effect.context<R>();
      const abort = new AbortController();
      let fatal: PutioUnauthorized | null = null;

      const tools = input.tools.map((t) =>
        tool({
          name: t.name,
          description: t.description,
          input: t.jsonSchema,
          execute: (args, rc) =>
            t.execute(Schema.decodeUnknownSync(Schema.Json)(args), context, AbortSignal.any([abort.signal, rc.signal]), (e) => {
              fatal = e;
              abort.abort();
            }),
        }),
      );

      let work: Promise<void> = Promise.resolve();
      yield* Effect.addFinalizer(() => Effect.promise(() => work.catch(() => undefined)).pipe(Effect.timeout(STOP_GRACE_MS), Effect.ignore));

      yield* Effect.tryPromise({
        try: (signal) =>
          (work = (async () => {
            signal.addEventListener("abort", () => abort.abort(), { once: true });

            const messages = [...input.messages];
            let providerError: unknown;

            const loop = AI.make({
              fetch: async () =>
                client.beta.messages
                  .create(
                    {
                      model: input.model,
                      max_tokens: 16_000,
                      stream: true,
                      system: input.system,
                      messages,
                      tools: input.tools.map(({ name, description, jsonSchema }) => ({
                        name,
                        description,
                        strict: true,
                        input_schema: { ...jsonSchema, type: "object" },
                      })),
                      thinking: { type: "adaptive", display: "summarized" },
                      output_config: { effort: "medium" },
                      cache_control: { type: "ephemeral" },
                    },
                    { signal: abort.signal },
                  )
                  .asResponse()
                  .catch((cause: unknown) => {
                    providerError = cause;
                    throw cause;
                  }),
            });

            const last = messages.at(-1)?.content;

            const events = loop.loop(
              {
                model: anthropic({ apiKey: false }).model(input.model),
                prompt: Predicate.isString(last) ? last : (last?.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n") ?? ""),
                tools,
                includeRaw: true,
                until: ({ steps }) => steps.length >= MAX_STEPS || input.canContinue?.() === false,
              },
              { signal: abort.signal },
            );

            let step: ReturnType<typeof signedStep> | undefined;
            let remaining = 0;
            const results: Array<{ type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }> = [];

            try {
              for await (const event of events) {
                if (fatal) throw fatal;

                if (event.type === "step-start") {
                  step = signedStep(input.partialEveryMs, (e) => Queue.offerUnsafe(queue, e), input.onUsage);
                } else if (event.type === "raw") {
                  step?.push(JSON.stringify(event.data));
                } else if (event.type === "step-finish" && step) {
                  const message = await step.finish();
                  step = undefined;
                  messages.push({ role: "assistant", content: message.content });
                  Queue.offerUnsafe(queue, { type: "assistant", message });
                  remaining = message.content.filter((b) => b.type === "tool_use").length;

                  if (message.stop_reason === "refusal" || input.canContinue?.() === false) break;

                  if (remaining && event.index + 1 >= MAX_STEPS) {
                    Queue.offerUnsafe(queue, { type: "capped" });
                    break;
                  }
                } else if (event.type === "tool-result") {
                  const { value, type } = event.result;
                  const result = { type: "tool_result", tool_use_id: event.id, content: Predicate.isString(value) ? value : JSON.stringify(value) } as const;
                  results.push(type === "error" ? { ...result, is_error: true } : result);

                  if (--remaining === 0) {
                    const message: BetaMessageParam = { role: "user", content: results.splice(0) };
                    messages.push(message);
                    Queue.offerUnsafe(queue, { type: "tool_results", message });

                    if (input.canContinue?.() === false) break;
                  }
                }
              }

              if (fatal) throw fatal;
            } catch (cause) {
              throw providerError ?? cause;
            } finally {
              step?.stop();
              await loop.dispose();
            }
          })()),
        catch: (e) => fatal ?? mapAnthropicError(e),
      });
      yield* Queue.end(queue);
    }),
  );
