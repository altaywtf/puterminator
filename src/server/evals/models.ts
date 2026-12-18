import { Effect, Predicate, Redacted, Schema } from "effect";
import { CREDIT_TOKENS } from "../../shared/contract";
import { OLLAMA_MODEL, ollamaMessages, ollamaUsage } from "../inference/ollama";
import { finalCost, gateway, generationID } from "../inference/router";

export const baseline = "claude-sonnet-5-5";

const rates = new Map<string, [number, number, number]>([
  [OLLAMA_MODEL, [0.3, 0.006, 1.2]],
  ["gemma4:31b", [0.14, 0.05, 0.4]],
  ["muse-spark-open", [1.25, 0.15, 4.25]],
  ["glm-5.3-flash", [0.15, 0.03, 0.5]],
]);

export const models = [baseline, ...rates.keys()];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

export const haiku = "claude-haiku-5-5";

const structuredRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      system: Schema.String,
      messages: Schema.Array(Schema.JsonObject),
      output_config: Schema.Struct({ format: Schema.Struct({ schema: Schema.JsonObject }) }),
    }),
  ),
);

export const subtitleModels = [haiku, OLLAMA_MODEL, "gemma4:31b"];

type Task = { kind: "chat" } | { kind: "subtitles"; instructions: string };

export const measuredClient = (model: string, key: Redacted.Redacted<string>, task: Task) => {
  const costs: Array<Promise<number | null>> = [];
  const receipts: Array<() => Promise<number | null>> = [];
  const status: Array<number> = [];
  const rate = rates.get(model);
  const api = model === baseline || model === haiku ? gateway({ routerKey: key, devUpstream: null }) : null;

  const subtitleRequest = (body: string, signal: AbortSignal, instructions: string) => {
    const { system, messages, output_config } = structuredRequest(body);
    const format = `Return only a JSON object matching this schema. No Markdown or commentary. ${JSON.stringify(output_config.format.schema)}`;

    return fetch("https://ollama.com/v1/messages", {
      method: "POST",
      redirect: "manual",
      signal,
      headers: { authorization: `Bearer ${Redacted.value(key)}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        temperature: 0,
        max_tokens: 32_000,
        thinking: { type: "disabled" },
        system: [system, format, instructions].filter(Boolean).join("\n\n"),
      }),
    });
  };

  const client: typeof fetch = async (_, init) => {
    if (!Predicate.isString(init?.body)) throw new Error("Missing request body");
    const body = init.body;

    const index = status.push(0) - 1;

    const timeout = AbortSignal.timeout(task.kind === "chat" ? 90_000 : 300_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

    const response = api
      ? await api.messages(
          JSON.stringify({
            ...decode(body),
            model: model === haiku ? "anthropic/claude-haiku-5.5" : "anthropic/claude-sonnet-5.5",
            provider: { only: ["anthropic"], allow_fallbacks: false, data_collection: "deny" },
          }),
          signal,
        )
      : task.kind === "chat"
        ? await ollamaMessages(key, body, model)
        : await subtitleRequest(body, signal, task.instructions);

    status[index] = response.status;

    if (response.ok && rate) {
      costs.push(
        ollamaUsage(response.clone(), model)
          .then((u) => (rate[0] * u.input_tokens + rate[1] * (u.cache_read_input_tokens ?? 0) + rate[2] * u.output_tokens) / 1e6)
          .catch(() => null),
      );
    } else if (response.ok && api) {
      const id = await generationID(response);

      const lookup = () =>
        Effect.runPromise(finalCost(id, api.lookup))
          .then((units) => units / CREDIT_TOKENS / 100)
          .catch(() => null);

      if (task.kind === "chat") costs.push(lookup());
      else receipts.push(lookup);
    }

    return response;
  };

  const cost = async () => {
    const charges = await Promise.all([...costs, ...receipts.map((lookup) => lookup())]);

    return charges.includes(null) || charges.length !== status.length || !charges.length ? null : charges.reduce<number>((sum, v) => sum + (v ?? 0), 0);
  };

  return { client, status, cost };
};
