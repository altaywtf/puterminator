import { Predicate, Redacted, Schema } from "effect";
import { CREDIT_TOKENS } from "../shared/contract";

export const OLLAMA_MODEL = "deepseek-v4.1-flash:1214";

const prompt = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  model: Schema.Literal(OLLAMA_MODEL),
  system: Schema.String,
  messages: Schema.Array(Schema.Struct({
    role: Schema.Literals(["user", "assistant"]),
    content: Schema.Union([Schema.String, Schema.Array(Schema.JsonObject)]),
  })),
  tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String, input_schema: Schema.JsonObject })),
})));

export const ollamaMessages = (key: Redacted.Redacted<string>, body: string) => {
  const request = prompt(body);

  const messages = request.messages.map(({ role, content }) => ({
    role,
    content: Predicate.isString(content) ? content : content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking"),
  }));

  return fetch("https://ollama.com/v1/messages", {
    method: "POST",
    redirect: "manual",
    headers: { authorization: `Bearer ${Redacted.value(key)}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ ...request, messages, stream: true, temperature: 0, max_tokens: 4096, thinking: { type: "disabled" } }),
    signal: AbortSignal.timeout(90_000),
  });
};

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const event = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const start = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.Literal(OLLAMA_MODEL), id: Schema.NonEmptyString }));
const usage = Schema.decodeUnknownSync(Schema.Struct({ input_tokens: count, output_tokens: count, cache_read_input_tokens: Schema.optional(count) }));

export const ollamaCharge = async (response: Response) => {
  const reader = response.body?.getReader();

  if (!reader) throw new Error("Missing Ollama stream");
  const decoder = new TextDecoder();
  let buffer = "";
  let started = false;
  let units: number | undefined;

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
          start(frame.message);
          started = true;
        } else if (!started || frame.type === "error" || frame.type === "message_start") {
          throw new Error("Unexpected Ollama event");
        } else if (frame.type === "message_delta") {
          const u = usage(frame.usage);
          const nanoDollars = u.input_tokens * 300 + (u.cache_read_input_tokens ?? 0) * 6 + u.output_tokens * 1200;
          const charge = Math.ceil(nanoDollars * CREDIT_TOKENS / 10_000_000);

          if (units !== undefined || !Number.isSafeInteger(charge) || charge <= 0) throw new Error("Invalid Ollama usage");
          units = charge;
        } else if (frame.type === "message_stop") {
          if (units === undefined) throw new Error("Missing Ollama usage");

          return units;
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
};
