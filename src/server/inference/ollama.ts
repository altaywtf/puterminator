import { Predicate, Redacted, Schema } from "effect";
import { CREDIT_TOKENS } from "../../shared/contract";

export const OLLAMA_MODEL = "deepseek-v4.1-flash:1214";

const prompt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.String,
      system: Schema.String,
      messages: Schema.Array(
        Schema.Struct({
          role: Schema.Literals(["user", "assistant"]),
          content: Schema.Union([Schema.String, Schema.Array(Schema.JsonObject)]),
        }),
      ),
      tools: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            description: Schema.String,
            input_schema: Schema.JsonObject,
          }),
        ),
      ),
      output_config: Schema.optionalKey(
        Schema.Struct({
          format: Schema.optionalKey(
            Schema.Struct({ type: Schema.Literal("json_schema"), schema: Schema.JsonObject }),
          ),
          instructions: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
);

export const ollamaMessages = (
  key: Redacted.Redacted<string>,
  body: string,
  model: string = OLLAMA_MODEL,
  instructions?: string,
) => {
  const request = prompt(body);
  const format = request.output_config?.format;

  if (request.model !== model) throw new Error("Unexpected Ollama request model");

  if (!!format === !!request.tools)
    throw new Error("Expected either chat tools or a subtitle schema");

  const system = format
    ? [
        request.system,
        `Return only a JSON object matching this schema. No Markdown or commentary. ${JSON.stringify(format.schema)}`,
        instructions ?? request.output_config?.instructions,
      ]
        .filter(Boolean)
        .join("\n\n")
    : request.system;

  const messages = request.messages.map(({ role, content }) => ({
    role,
    content: Predicate.isString(content)
      ? content
      : content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking"),
  }));

  return fetch("https://ollama.com/v1/messages", {
    method: "POST",
    redirect: "manual",
    headers: {
      authorization: `Bearer ${Redacted.value(key)}`,
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      messages,
      tools: request.tools,
      system,
      stream: true,
      temperature: 0,
      max_tokens: format ? 32_000 : 4096,
      thinking: { type: "disabled" },
    }),
    signal: AbortSignal.timeout(format ? 300_000 : 90_000),
  });
};

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const event = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const start = Schema.decodeUnknownSync(
  Schema.Struct({ model: Schema.String, id: Schema.NonEmptyString }),
);

const usage = Schema.decodeUnknownSync(
  Schema.Struct({
    input_tokens: count,
    output_tokens: count,
    cache_read_input_tokens: Schema.optional(count),
  }),
);

export const ollamaUsage = async (response: Response, model: string) => {
  const reader = response.body?.getReader();

  if (!reader) throw new Error("Missing Ollama stream");
  const decoder = new TextDecoder();
  let buffer = "";
  let started = false;
  let counts: ReturnType<typeof usage> | undefined;

  try {
    for (;;) {
      const part = await reader.read();

      if (part.done) throw new Error("Missing Ollama message_stop");
      const lines = (buffer + decoder.decode(part.value, { stream: true })).split("\n");
      buffer = lines.pop() ?? "";

      if (buffer.length > 65_536) throw new Error("Oversized Ollama event");

      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const frame = event(line.slice(5).trim());

        if (frame.type === "ping") continue;

        if (frame.type === "message_start" && !started) {
          if (start(frame.message).model !== model) throw new Error("Unexpected Ollama model");
          started = true;
        } else if (!started || frame.type === "error" || frame.type === "message_start") {
          throw new Error("Unexpected Ollama event");
        } else if (frame.type === "message_delta") {
          if (counts) throw new Error("Duplicate Ollama usage");
          counts = usage(frame.usage);
        } else if (frame.type === "message_stop") {
          if (!counts) throw new Error("Missing Ollama usage");

          return counts;
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
};

export const ollamaCharge = async (response: Response) => {
  const u = await ollamaUsage(response, OLLAMA_MODEL);

  const nanoDollars =
    u.input_tokens * 300 + (u.cache_read_input_tokens ?? 0) * 6 + u.output_tokens * 1200;

  const charge = Math.ceil((nanoDollars * CREDIT_TOKENS) / 10_000_000);

  if (!Number.isSafeInteger(charge) || charge <= 0) throw new Error("Invalid Ollama usage");

  return charge;
};
