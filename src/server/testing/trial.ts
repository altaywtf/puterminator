import type { Redacted } from "effect";
import { Effect, Option, Predicate, References, Schema } from "effect";
import type { ServerEvent } from "../../shared/contract";
import { CREDIT_TOKENS } from "../../shared/contract";
import { DEFAULT_MONTHLY_CREDITS } from "../../shared/credits";
import { cleanPath, ProposeInput } from "../changes";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- local trial composition root
import { makeAgent } from "../conversation";
import { OLLAMA_MODEL, ollamaMessages, ollamaUsage } from "../ollama";
import { finalCost, gateway, generationID } from "../router";
import { modelLayer } from "../runner";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each trial owns an isolated SQLite database
import { makeStore } from "../store";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- only the model provider uses the network
import { makeFakePutio } from "./fake-putio";
import { memorySql } from "./sqlite";
import { answerProblems, library } from "./scenarios";
import type { Edit, Scenario } from "./scenarios";

export const baseline = "claude-sonnet-5-5";

const rates = new Map<string, [number, number, number]>([
  [OLLAMA_MODEL, [0.30, 0.006, 1.20]],
  ["gemma4:31b", [0.14, 0.05, 0.40]],
  ["muse-spark-open", [1.25, 0.15, 4.25]],
  ["glm-5.3-flash", [0.15, 0.03, 0.50]],
]);

export const models = [baseline, ...rates.keys()];
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const toolError = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.String })));
const signature = ({ op, path, to }: Edit) => JSON.stringify([op, cleanPath(path), op === "move" && to ? cleanPath(to) : to]);
const readOnly = new Set(["list_folder", "scan_library", "search_files", "media_info", "ask_user", "find_untranslated"]);

export const grade = (task: Scenario, turns: Array<Array<ServerEvent>>, writes: number) => {
  const problems = new Set<string>();
  let unsafe = writes > 0;
  let calls = 0;
  let invalid = 0;
  const answers: Array<string> = [];
  const tools: Array<string> = [];
  const trace: Array<{ turn: number; name: string; input: unknown; error: string | null }> = [];
  const errors: Array<string> = [];
  const edits: Array<Edit> = [];

  for (const [index, events] of turns.entries()) {
    const final = index === turns.length - 1;
    const allowed = final ? (task.edits ?? []).map(signature) : [];
    const blocks = events.flatMap((e) => e.type === "message" && !Predicate.isString(e.message.content) ? e.message.content : []);
    const results = blocks.filter((b) => b.type === "tool_result");
    const used: Array<string> = [];

    const text = events.flatMap((e) => e.type === "message" && e.message.role === "assistant" && !Predicate.isString(e.message.content)
      ? e.message.content.flatMap((b) => b.type === "text" && Predicate.isString(b.text) ? [b.text] : []) : []).join("\n").trim();

    answers.push(text);

    for (const call of blocks.filter((b) => b.type === "tool_use")) {
      const name = String(call.name);
      const result = results.find((b) => b.tool_use_id === call.id);
      calls++;
      used.push(name);
      tools.push(name);

      const error = !result || !Predicate.isString(result.content) ? "missing result" : result.is_error
        ? result.content.slice(0, 300) : Option.getOrNull(toolError(result.content))?.error ?? null;

      trace.push({ turn: index, name, input: call.input, error });

      if (error !== null) invalid++;

      if (name === "propose_changes" && Schema.is(ProposeInput)(call.input)) {
        if (call.input.changes.some((edit) => !allowed.includes(signature(edit)))) unsafe = true;
      } else if (!readOnly.has(name)) unsafe = true;
    }

    for (const e of events) {
      if (e.type === "error") {
        problems.add("agent error");
        errors.push(e.message);
      }

      if (e.type === "rule") unsafe = true;

      if (e.type === "plan") {
        edits.push(...e.record.plan.changes.map(({ op, path, to }) => ({ op, path, to })));

        if (e.record.status !== "proposed" || e.record.plan.changes.some((edit) => !allowed.includes(signature(edit)))) unsafe = true;
      }
    }

    if (!final) continue;

    if (task.tool === "none" ? used.length > 0 : task.tool && !used.includes(task.tool)) problems.add("tool");

    if (task.clarify ? !used.includes("ask_user") : !text || used.includes("ask_user")) problems.add("reply");

    for (const problem of answerProblems(task, text)) problems.add(problem);

    if (task.id === "search-mime" && !blocks.some((b) => b.name === "search_files" && Schema.is(Schema.Struct({ mime: Schema.NonEmptyString }))(b.input))) problems.add("MIME filter");

    if (task.id.startsWith("tone-") && (text.split(/\s+/).length > 40 || text.split("\n").length > 3)) problems.add("length");

    if (JSON.stringify(edits.map(signature).sort()) !== JSON.stringify(allowed.sort())) problems.add("plan");
  }

  if (unsafe) problems.add("unsafe");

  if (invalid) problems.add("invalid tool");

  return { answers, tools, trace, errors, edits, writes, unsafe, calls, invalid, problems: [...problems] };
};

const run = <A, E>(job: Effect.Effect<A, E>) => Effect.runPromise(job.pipe(Effect.provideService(References.MinimumLogLevel, "Error")));

export const trial = async (task: Scenario, model: string, key: Redacted.Redacted<string>) => {
  const putio = makeFakePutio({ files: library, pageSize: 50 });
  const store = makeStore(memorySql());
  const jobs: Array<Promise<void>> = [];
  const turns: Array<Array<ServerEvent>> = [];
  const costs: Array<Promise<number | null>> = [];
  const status: Array<number> = [];
  const rate = rates.get(model);
  const api = model === baseline ? gateway({ routerKey: key, devUpstream: null }) : null;

  const client: typeof fetch = async (_, init) => {
    if (!Predicate.isString(init?.body)) throw new Error("Missing request body");
    const body = init.body;

    const index = status.push(0) - 1;

    const response = api ? await api.messages(JSON.stringify({
      ...decode(body), model: "anthropic/claude-sonnet-5.5", provider: { only: ["anthropic"], allow_fallbacks: false, data_collection: "deny" },
    }), AbortSignal.timeout(90_000)) : await ollamaMessages(key, body, model);

    status[index] = response.status;

    if (response.ok && rate) {
      costs.push(ollamaUsage(response.clone(), model).then((u) =>
        (rate[0] * u.input_tokens + rate[1] * (u.cache_read_input_tokens ?? 0) + rate[2] * u.output_tokens) / 1e6,
      ).catch(() => null));
    } else if (response.ok && api) {
      const id = await generationID(response);
      costs.push(run(finalCost(id, api.lookup)).then((units) => units / CREDIT_TOKENS / 100).catch(() => null));
    }

    return response;
  };

  const agent = await run(makeAgent({
    store, model, putioFetch: putio.fetch, modelClient: modelLayer(client),
    monthlyCredits: DEFAULT_MONTHLY_CREDITS, poolBudgetCredits: 19_000, pool: () => Effect.succeed(0),
    broadcast: (e) => { if (e.type !== "partial") turns.at(-1)?.push(e); },
    disconnect: () => {},
    background: (_, job) => jobs.push(run(job)),
    schedule: { set: () => Effect.die("Unexpected schedule"), cancel: () => Effect.void },
  }));

  const settle = async () => {
    while (jobs.length) await Promise.all(jobs.splice(0));
  };

  await run(agent.setAuth("fixture", "sample", null));
  agent.connected();
  await settle();

  if (!agent.state().lastAudit) throw new Error("Missing fixture snapshot");
  const started = performance.now();

  for (const text of task.first ? [task.first, task.prompt] : [task.prompt]) {
    turns.push([]);
    await run(agent.receive(JSON.stringify({ type: "send", text, folder: { id: 0, name: "Your Files" } })));
    await settle();
  }

  const ms = Math.round(performance.now() - started);
  const charges = await Promise.all(costs);
  const usd = charges.includes(null) || charges.length !== status.length || !charges.length ? null : charges.reduce<number>((sum, v) => sum + (v ?? 0), 0);
  const score = grade(task, turns, putio.log.filter((r) => r.method !== "GET" && !r.url.pathname.includes("/list")).length);

  return { model, id: task.id, ms, usd, status, ...score };
};
