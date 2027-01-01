import { AI, tool } from "@opencode/ai";
import { anthropic } from "@opencode/ai/providers";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Predicate,
  Queue,
  Schema,
  Stream,
} from "effect";
import { ContentBlock } from "../../shared/contract";
import type { MessageParam } from "../../shared/contract";
import type { JsonSchema } from "effect";
import { rateLimitMessage } from "../library/putio";
import type { PutioError, PutioUnauthorized } from "../library/putio";

export class ModelClient extends Context.Service<ModelClient, typeof fetch>()(
  "puterminator/ModelClient",
) {}

export const modelLayer = (transport: typeof fetch) => Layer.succeed(ModelClient, transport);

class ProviderError extends Error {
  constructor(
    readonly status: number,
    readonly headers: Headers,
    message: string,
  ) {
    super(message);
  }
}

const Usage = Schema.Struct({
  input_tokens: Schema.Finite,
  output_tokens: Schema.Finite,
  cache_creation_input_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  cache_read_input_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
});

type Usage = typeof Usage.Type;

type ModelRequest = {
  readonly model: string;
  readonly system: string;
  readonly messages: ReadonlyArray<MessageParam>;
  readonly max_tokens: number;
  readonly thinking: Schema.JsonObject;
  readonly output_config: Schema.JsonObject;
  readonly tools?: ReadonlyArray<{
    name: string;
    description: string;
    strict: true;
    input_schema: JsonSchema.JsonSchema;
  }>;
  readonly cache_control?: { type: "ephemeral" };
};

const provider = (transport: typeof fetch, signal: AbortSignal, payload: ModelRequest) => {
  let error: unknown;
  let requests = 0;

  const ai = AI.make({
    fetch: async () => {
      try {
        signal.throwIfAborted();

        if (++requests > (payload.tools ? MAX_STEPS : 1))
          throw new Error("Model request limit reached");

        const response = await transport("https://ollama.com/v1/messages", {
          method: "POST",
          body: JSON.stringify({ ...payload, stream: true }),
          signal,
        });

        if (!response.ok) {
          const limited = response.status === 402 || SPEND_LIMIT.test(await response.text());
          throw new ProviderError(
            response.status,
            response.headers,
            limited ? "Spend limit" : "Inference rejected",
          );
        }

        return response;
      } catch (cause) {
        error = cause;
        throw cause;
      }
    },
  });

  return { ai, error: () => error };
};

const weightedTokens = (u: Usage) =>
  Math.ceil(
    u.input_tokens +
      (u.cache_creation_input_tokens ?? 0) * 1.25 +
      (u.cache_read_input_tokens ?? 0) * 0.05 +
      u.output_tokens * 5,
  );

const CHARS_PER_TOKEN = 4;

const withStreamedOutput = (u: Usage, streamedChars: number): Usage => ({
  ...u,
  output_tokens: Math.max(u.output_tokens, Math.ceil(streamedChars / CHARS_PER_TOKEN)),
});

type Metered = { readonly usage: Usage; readonly model: string; readonly content: unknown };

export const logUsage = (
  route: string,
  m: { readonly model: string; readonly stop_reason: string | null; readonly usage: Usage },
) =>
  Effect.logInfo("model usage", {
    route,
    model: m.model,
    stop: m.stop_reason,
    input: m.usage.input_tokens,
    cacheWrite: m.usage.cache_creation_input_tokens ?? 0,
    cacheRead: m.usage.cache_read_input_tokens ?? 0,
    output: m.usage.output_tokens,
  });

const usageMeter = (pay: (tokens: number) => void) => {
  let charged = 0;

  const charge = (m: Metered) => {
    const total = weightedTokens(m.usage);

    if (total > charged) pay(total - charged);
    charged = Math.max(charged, total);
  };

  return {
    charge,
    chargeStreamed: (m: Metered) =>
      charge({ ...m, usage: withStreamedOutput(m.usage, JSON.stringify(m.content).length) }),
  };
};

const STOP_GRACE_MS = 5000;

export const MAX_STEPS = 8;

const SPEND_LIMIT = /quota|usage limit|spend limit|regain access/i;

export const inferenceFailure = (message: string) => {
  switch (message) {
    case "Missing message start":
    case "Missing content block":
    case "Incomplete model response":
    case "Missing generation":
    case "Inference failed":
    case "Model unavailable":
    case "Model request limit reached":
    case "Invalid provider frame":
      return message;
    default:
      return "AnthropicUnavailable";
  }
};

export const MODEL_LIMIT = "the model has reached its usage limit. try again later.";

export const isProviderLimit = (cause: unknown) =>
  cause instanceof ProviderError &&
  (cause.status === 429 ||
    (cause.status >= 400 && cause.status < 500 && SPEND_LIMIT.test(cause.message)));

class AnthropicRateLimited extends Schema.TaggedError<
  AnthropicRateLimited,
  { readonly brand: unique symbol }
>()("AnthropicRateLimited", {
  retryAfterSec: Schema.NullOr(Schema.Finite),
}) {}

class AnthropicOverloaded extends Schema.TaggedError<
  AnthropicOverloaded,
  { readonly brand: unique symbol }
>()("AnthropicOverloaded", {}) {}

class AnthropicRejected extends Schema.TaggedError<
  AnthropicRejected,
  { readonly brand: unique symbol }
>()("AnthropicRejected", {
  status: Schema.Finite,
  message: Schema.String,
}) {}

class AnthropicUnavailable extends Schema.TaggedError<
  AnthropicUnavailable,
  { readonly brand: unique symbol }
>()("AnthropicUnavailable", {
  message: Schema.String,
}) {}

export type TurnError =
  | AnthropicRateLimited
  | AnthropicOverloaded
  | AnthropicRejected
  | AnthropicUnavailable
  | PutioUnauthorized;

const decodeRetryAfter = Schema.decodeUnknownOption(
  Schema.FiniteFromString.check(Schema.isGreaterThanOrEqualTo(0)),
);

const mapProviderError = (cause: unknown): TurnError => {
  if (cause instanceof ProviderError) {
    const status = cause.status;

    if (isProviderLimit(cause)) {
      const ra = decodeRetryAfter(cause.headers.get("retry-after"));

      return new AnthropicRateLimited({ retryAfterSec: Option.getOrNull(ra) });
    }

    if (status === 529) return new AnthropicOverloaded({});

    if (status >= 400 && status < 500)
      return new AnthropicRejected({ status, message: cause.message });
  }

  return new AnthropicUnavailable({
    message: Schema.isSchemaError(cause)
      ? "Invalid provider frame"
      : cause instanceof Error
        ? cause.message
        : String(cause),
  });
};

export interface EffectTool<R> {
  /** Phantom, covariant: lets runTurn infer the union of every tool's requirements. */
  readonly _R?: R;
  readonly name: string;
  readonly jsonSchema: JsonSchema.JsonSchema;
  readonly description: string;
  readonly execute: (
    args: Schema.Json,
    context: Context.Context<R>,
    signal: AbortSignal,
    onFatal: (e: PutioUnauthorized) => void,
  ) => Promise<string>;
}

const strictJsonSchema = (schema: Schema.Top): JsonSchema.JsonSchema => {
  const doc = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });

  const root: JsonSchema.JsonSchema =
    doc.schema.type === "object"
      ? { ...doc.schema }
      : { type: "object", properties: {}, required: [], additionalProperties: false };

  const problems: Array<string> = [];

  const walk = (node: JsonSchema.JsonSchema, at: string) => {
    for (const k of [
      "minimum",
      "maximum",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "multipleOf",
      "minLength",
      "maxLength",
      "pattern",
      "$ref",
    ]) {
      if (k in node) problems.push(`${at}: ${k}`);
    }

    if (node.type === "object") {
      if (node.additionalProperties !== false)
        problems.push(`${at}: additionalProperties not false`);
      const required = new Set(Array.isArray(node.required) ? node.required : []);

      for (const p of Object.keys(
        Predicate.isObjectOrArray(node.properties) ? node.properties : {},
      )) {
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

      const exit = await Effect.runPromiseExit(def.run(args).pipe(Effect.provideContext(context)), {
        signal,
      });

      if (Exit.isSuccess(exit)) return exit.value;
      const err = Cause.findErrorOption(exit.cause);

      if (Option.isNone(err))
        throw new Error(Cause.hasInterrupts(exit.cause) ? "Interrupted." : "Tool crashed.");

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

type AssistantMessage = {
  readonly model: string;
  readonly usage: Usage;
  readonly content: Array<ContentBlock>;
  readonly stop_reason: string;
};

export type TurnEvent =
  | { readonly type: "partial"; readonly content: ReadonlyArray<ContentBlock> }
  | { readonly type: "assistant"; readonly message: AssistantMessage }
  | { readonly type: "tool_results"; readonly message: MessageParam }
  | { readonly type: "capped" };

const frame = Schema.decodeUnknownSync(
  Schema.Struct({
    type: Schema.String,
    message: Schema.optional(Schema.Struct({ model: Schema.String, usage: Usage })),
    index: Schema.optional(Schema.Int),
    content_block: Schema.optional(ContentBlock),
    delta: Schema.optional(Schema.JsonObject),
    usage: Schema.optional(
      Schema.Struct({
        input_tokens: Schema.optionalKey(Schema.Finite),
        cache_read_input_tokens: Schema.optionalKey(Schema.Finite),
        output_tokens: Schema.Finite,
      }),
    ),
  }),
);

const parseInput = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));

const signedStep = (
  pay?: (tokens: number) => void,
  partialEveryMs = Infinity,
  emit?: (blocks: ReadonlyArray<ContentBlock>) => void,
) => {
  const meter = pay && usageMeter(pay);
  let sent = 0;
  const content: Array<ContentBlock> = [];
  const inputs = new Map<number, string>();
  let message: { model: string; usage: Usage } | undefined;
  let stop: string | undefined;
  let complete = false;

  return {
    push: (event: ReturnType<typeof frame>) => {
      const { index, delta } = event;

      if (event.type === "ping") return;

      if (event.type === "message_start") message = event.message;

      if (!message) throw new Error("Missing message start");

      if (event.type === "message_delta") {
        if (event.usage) message = { ...message, usage: { ...message.usage, ...event.usage } };

        if (Predicate.isString(delta?.stop_reason)) stop = delta.stop_reason;
      }

      if (event.type === "message_stop") complete = true;

      if (event.type === "message_delta" || event.type === "message_start")
        meter?.charge({ ...message, content });

      if (index === undefined) return;

      if (event.content_block) content[index] = event.content_block;
      const block = content[index];

      if (!block) throw new Error("Missing content block");

      if (delta) {
        for (const key of ["text", "thinking", "signature"]) {
          const value = delta[key];

          if (Predicate.isString(value))
            content[index] = { ...block, [key]: String(block[key] ?? "") + value };
        }

        if (Predicate.isString(delta.partial_json))
          inputs.set(index, (inputs.get(index) ?? "") + delta.partial_json);
      }

      const json = inputs.get(index);

      if (event.type === "content_block_stop" && json)
        content[index] = { ...block, input: parseInput(json) };

      if (!emit || Date.now() - sent < partialEveryMs) return;
      sent = Date.now();
      emit([...content]);
    },
    finish: (): AssistantMessage => {
      if (!message || !complete || !stop) throw new Error("Incomplete model response");

      return { ...message, content, stop_reason: stop };
    },
    stop: () => {
      if (message) meter?.chargeStreamed({ ...message, content });
    },
  };
};

export const structured = async (
  client: typeof fetch,
  request: {
    model: string;
    system: string;
    content: string;
    schema: Schema.JsonObject;
    instructions: string;
  },
  signal: AbortSignal,
  pay?: (tokens: number) => void,
) => {
  const { model, system, content, schema, instructions } = request;

  const session = provider(client, signal, {
    model,
    system,
    messages: [{ role: "user", content }],
    max_tokens: 32_000,
    thinking: { type: "disabled" },
    output_config: { format: { type: "json_schema", schema }, instructions },
  });

  await using ai = session.ai;
  const step = signedStep(pay);

  try {
    for await (const event of ai.stream(
      { model: anthropic({ apiKey: false }).model(model), prompt: content, includeRaw: true },
      { signal },
    )) {
      if (event.type === "raw") step.push(frame(event.data));
    }

    return step.finish();
  } catch (cause) {
    step.stop();
    throw session.error() ?? cause;
  }
};

export interface TurnInput<R> {
  readonly model: string;
  readonly system: string;
  readonly messages: ReadonlyArray<MessageParam>;
  readonly tools: ReadonlyArray<EffectTool<R>>;
  readonly partialEveryMs: number;
  /** Estimate weighted tokens only for callers without provider receipts. */
  readonly onUsage?: ((weightedTokens: number) => void) | undefined;
  /** Checked before each follow-up request; false ends the turn with its tool calls unanswered. */
  readonly canContinue?: () => boolean;
}

/**
 * One user turn as a Stream. Interrupting the consumer closes the scope, which aborts the signal
 * Effect.tryPromise hands over, which aborts the runner's HTTP stream and any running tool.
 */
export const runTurn = <R>(
  input: TurnInput<R>,
): Stream.Stream<TurnEvent, TurnError, ModelClient | R> =>
  Stream.callback<TurnEvent, TurnError, ModelClient | R>((queue) =>
    Effect.gen(function* () {
      const client = yield* ModelClient;
      const context = yield* Effect.context<R>();
      const abort = new AbortController();
      let fatal: PutioUnauthorized | null = null;

      const tools = input.tools.map((t) =>
        tool({
          name: t.name,
          description: t.description,
          input: t.jsonSchema,
          execute: (args, rc) =>
            t.execute(
              Schema.decodeUnknownSync(Schema.Json)(args),
              context,
              AbortSignal.any([abort.signal, rc.signal]),
              (e) => {
                fatal = e;
                abort.abort();
              },
            ),
        }),
      );

      let work: Promise<void> = Promise.resolve();
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => work.catch(() => undefined)).pipe(
          Effect.timeout(STOP_GRACE_MS),
          Effect.ignore,
        ),
      );

      yield* Effect.tryPromise({
        try: (signal) =>
          (work = (async () => {
            signal.addEventListener("abort", () => abort.abort(), { once: true });

            const messages = [...input.messages];

            const session = provider(client, abort.signal, {
              model: input.model,
              max_tokens: 16_000,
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
            });

            await using ai = session.ai;
            const last = messages.at(-1)?.content;

            const events = ai.loop(
              {
                model: anthropic({ apiKey: false }).model(input.model),
                prompt: Predicate.isString(last)
                  ? last
                  : (last?.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n") ?? ""),
                tools,
                includeRaw: true,
                until: () => input.canContinue?.() === false,
              },
              { signal: abort.signal },
            );

            let step: ReturnType<typeof signedStep> | undefined;
            let remaining = 0;
            let atLimit = false;

            const results: Array<{
              type: "tool_result";
              tool_use_id: string;
              content: string;
              is_error?: boolean;
            }> = [];

            try {
              for await (const event of events) {
                if (fatal) throw fatal;

                if (event.type === "step-start") {
                  step = signedStep(input.onUsage, input.partialEveryMs, (content) =>
                    Queue.offerUnsafe(queue, { type: "partial", content }),
                  );
                } else if (event.type === "raw") {
                  step?.push(frame(event.data));
                } else if (event.type === "step-finish" && step) {
                  const message = step.finish();
                  step = undefined;
                  messages.push({ role: "assistant", content: message.content });
                  Queue.offerUnsafe(queue, { type: "assistant", message });
                  remaining = message.content.filter((b) => b.type === "tool_use").length;

                  if (message.stop_reason === "refusal" || input.canContinue?.() === false) break;

                  atLimit = event.index + 1 >= MAX_STEPS;
                } else if (event.type === "tool-result") {
                  const { value, type } = event.result;

                  const result = {
                    type: "tool_result",
                    tool_use_id: event.id,
                    content: Predicate.isString(value) ? value : JSON.stringify(value),
                  } as const;

                  results.push(type === "error" ? { ...result, is_error: true } : result);

                  if (--remaining === 0) {
                    const message: MessageParam = { role: "user", content: results.splice(0) };
                    messages.push(message);
                    Queue.offerUnsafe(queue, { type: "tool_results", message });

                    if (input.canContinue?.() === false) break;

                    if (atLimit) {
                      Queue.offerUnsafe(queue, { type: "capped" });
                      break;
                    }
                  }
                }
              }

              if (fatal) throw fatal;
            } catch (cause) {
              throw session.error() ?? cause;
            } finally {
              step?.stop();
            }
          })()),
        catch: (e) => fatal ?? mapProviderError(e),
      });
      yield* Queue.end(queue);
    }),
  );
