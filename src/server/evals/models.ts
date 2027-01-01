import { Predicate, Redacted, Schema } from "effect";
import { OLLAMA_MODEL, ollamaMessages, ollamaUsage } from "../inference/ollama";

export const baseline = OLLAMA_MODEL;

const rates = new Map<string, [number, number, number]>([
  [OLLAMA_MODEL, [0.3, 0.006, 1.2]],
  ["gemma4:31b", [0.14, 0.05, 0.4]],
  ["muse-spark-open", [1.25, 0.15, 4.25]],
  ["glm-5.3-flash", [0.15, 0.03, 0.5]],
]);

export const models = [...rates.keys()];
export const subtitleModels = [OLLAMA_MODEL, "gemma4:31b"];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

export const credential = () => {
  const key = process.env.OLLAMA_API_KEY?.trim();
  delete process.env.OLLAMA_API_KEY;

  if (!key) throw new Error("Supply OLLAMA_API_KEY through a secret manager");

  return Redacted.make(key);
};

export const measuredClient = (
  model: string,
  key: Redacted.Redacted<string>,
  instructions?: string,
) => {
  const costs: Array<Promise<number | null>> = [];
  const status: Array<number> = [];
  const rate = rates.get(model);

  if (!rate) throw new Error("Missing model rates");

  const client: typeof fetch = async (_, init) => {
    if (!Predicate.isString(init?.body)) throw new Error("Missing request body");
    const index = status.push(0) - 1;

    const body =
      model === OLLAMA_MODEL ? init.body : JSON.stringify({ ...decode(init.body), model });

    const response = await ollamaMessages(key, body, model, instructions);
    status[index] = response.status;

    if (response.ok) {
      costs.push(
        ollamaUsage(response.clone(), model)
          .then(
            (u) =>
              (rate[0] * u.input_tokens +
                rate[1] * (u.cache_read_input_tokens ?? 0) +
                rate[2] * u.output_tokens) /
              1e6,
          )
          .catch(() => null),
      );
    }

    return response;
  };

  const cost = async () => {
    const charges = await Promise.all(costs);

    return charges.includes(null) || charges.length !== status.length || !charges.length
      ? null
      : charges.reduce<number>((sum, v) => sum + (v ?? 0), 0);
  };

  return { client, status, cost };
};
