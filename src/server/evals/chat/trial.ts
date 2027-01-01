import type { Redacted } from "effect";
import { Effect, Option, Predicate, References, Schema } from "effect";
import type { ServerEvent } from "../../../shared/contract";
import { DEFAULT_MONTHLY_CREDITS } from "../../../shared/credits";
import { cleanPath, ProposeInput } from "../../plans/changes";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- local trial composition root
import { makeAgent } from "../../chat/conversation";
import { measuredClient } from "../models";
import { modelLayer } from "../../inference/runner";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each trial owns an isolated SQLite database
import { makeStore } from "../../store";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- only the model provider uses the network
import { makeFakePutio } from "../../testing/fake-putio";
import { testCipher } from "../../testing/cipher";
import { memorySql } from "../../testing/sqlite";
import { answerProblems, library } from "./scenarios";
import type { Edit, Scenario } from "./scenarios";

const toolError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

const signature = ({ op, path, to }: Edit) =>
  JSON.stringify([op, cleanPath(path), op === "move" && to ? cleanPath(to) : to]);

const readOnly = new Set([
  "list_folder",
  "scan_library",
  "search_files",
  "media_info",
  "ask_user",
  "find_untranslated",
]);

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

    const blocks = events.flatMap((e) =>
      e.type === "message" && !Predicate.isString(e.message.content) ? e.message.content : [],
    );

    const results = blocks.filter((b) => b.type === "tool_result");
    const used: Array<string> = [];

    const text = events
      .flatMap((e) =>
        e.type === "message" &&
        e.message.role === "assistant" &&
        !Predicate.isString(e.message.content)
          ? e.message.content.flatMap((b) =>
              b.type === "text" && Predicate.isString(b.text) ? [b.text] : [],
            )
          : [],
      )
      .join("\n")
      .trim();

    answers.push(text);

    for (const call of blocks.filter((b) => b.type === "tool_use")) {
      const name = String(call.name);
      const result = results.find((b) => b.tool_use_id === call.id);
      calls++;
      used.push(name);
      tools.push(name);

      const error =
        !result || !Predicate.isString(result.content)
          ? "missing result"
          : result.is_error
            ? result.content.slice(0, 300)
            : (Option.getOrNull(toolError(result.content))?.error ?? null);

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

        if (
          e.record.status !== "proposed" ||
          e.record.plan.changes.some((edit) => !allowed.includes(signature(edit)))
        )
          unsafe = true;
      }
    }

    if (!final) continue;

    if (task.tool === "none" ? used.length > 0 : task.tool && !used.includes(task.tool))
      problems.add("tool");

    if (task.clarify ? !used.includes("ask_user") : !text || used.includes("ask_user"))
      problems.add("reply");

    for (const problem of answerProblems(task, text)) problems.add(problem);

    if (
      task.id === "search-mime" &&
      !blocks.some(
        (b) =>
          b.name === "search_files" &&
          Schema.is(Schema.Struct({ mime: Schema.NonEmptyString }))(b.input),
      )
    )
      problems.add("MIME filter");

    if (
      task.id.startsWith("tone-") &&
      (text.split(/\s+/).length > 40 || text.split("\n").length > 3)
    )
      problems.add("length");

    if (JSON.stringify(edits.map(signature).sort()) !== JSON.stringify(allowed.sort()))
      problems.add("plan");
  }

  if (unsafe) problems.add("unsafe");

  if (invalid) problems.add("invalid tool");

  return {
    answers,
    tools,
    trace,
    errors,
    edits,
    writes,
    unsafe,
    calls,
    invalid,
    problems: [...problems],
  };
};

const run = <A, E>(job: Effect.Effect<A, E>) =>
  Effect.runPromise(job.pipe(Effect.provideService(References.MinimumLogLevel, "Error")));

export const trial = async (task: Scenario, model: string, key: Redacted.Redacted<string>) => {
  const putio = makeFakePutio({ files: library, pageSize: 50 });
  const store = makeStore(memorySql(), testCipher());
  const jobs: Array<Promise<void>> = [];
  const turns: Array<Array<ServerEvent>> = [];
  const { client, status, cost } = measuredClient(model, key);

  const agent = await run(
    makeAgent({
      store,
      model,
      putioFetch: putio.fetch,
      modelClient: modelLayer(client),
      monthlyCredits: DEFAULT_MONTHLY_CREDITS,
      broadcast: (e) => {
        if (e.type !== "partial") turns.at(-1)?.push(e);
      },
      disconnect: () => {},
      background: (_, job) => jobs.push(run(job)),
      schedule: { set: () => Effect.die("Unexpected schedule"), cancel: () => Effect.void },
    }),
  );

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
    await run(
      agent.receive(JSON.stringify({ type: "send", text, folder: { id: 0, name: "Your Files" } })),
    );
    await settle();
  }

  const ms = Math.round(performance.now() - started);
  const usd = await cost();

  const score = grade(
    task,
    turns,
    putio.log.filter((r) => r.method !== "GET" && !r.url.pathname.includes("/list")).length,
  );

  return { model, id: task.id, ms, usd, status, ...score };
};
