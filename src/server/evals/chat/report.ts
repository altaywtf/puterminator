import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stripVTControlCharacters } from "node:util";
import { Schema } from "effect";
import { answerProblems, scenarios } from "./scenarios";
import { baseline as deployed } from "../models";

const strings = Schema.Array(Schema.String);
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const run = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      revision: Schema.String,
      selected: strings,
      runs: Schema.Int,
      ids: strings,
      started: Schema.String,
    }),
  ),
);

const row = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.String,
      id: Schema.String,
      repeat: count,
      blind: Schema.String,
      answers: strings,
      problems: strings,
      unsafe: Schema.Boolean,
      writes: count,
      calls: count,
      invalid: count,
      ms: count,
      usd: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ),
);

type Row = ReturnType<typeof row>;

const mark = Schema.NullOr(Schema.Literals([1, 2, 3, 4, 5]));

const ratings = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        blind: Schema.String,
        prompt: Schema.String,
        answer: Schema.String,
        accuracy: mark,
        usefulness: mark,
        tone: mark,
      }),
    ),
  ),
);

const review = (dir: string, rows: Array<Row>) => {
  const file = `${dir}/blind.json`;

  const questions = rows
    .flatMap(({ id, blind, answers }) => {
      const task = scenarios.find((s) => s.id === id);

      return task?.blind
        ? [
            {
              blind,
              prompt: task.prompt,
              answer: answers.at(-1) ?? "",
              accuracy: null,
              usefulness: null,
              tone: null,
            },
          ]
        : [];
    })
    .sort((a, b) => a.blind.localeCompare(b.blind));

  if (!existsSync(file)) writeFileSync(file, JSON.stringify(questions, null, 2), { flag: "wx" });
  const scores = new Map<string, number>();
  const saved = new Map<string, ReturnType<typeof ratings>[number]>();

  for (const item of ratings(readFileSync(file, "utf8"))) {
    const question = questions.find((q) => q.blind === item.blind);

    if (
      !question ||
      question.prompt !== item.prompt ||
      question.answer !== item.answer ||
      saved.has(item.blind)
    )
      throw new Error("Mismatched or duplicate blind answer");
    saved.set(item.blind, item);

    if (item.accuracy && item.usefulness && item.tone)
      scores.set(item.blind, (item.accuracy + item.usefulness + item.tone) / 3);
  }

  if (saved.size !== questions.length) {
    writeFileSync(
      `${file}.tmp`,
      JSON.stringify(
        questions.map((q) => saved.get(q.blind) ?? q),
        null,
        2,
      ),
    );
    renameSync(`${file}.tmp`, file);
  }

  return scores;
};

export const rate = async (dir: string) => {
  const file = `${dir}/blind.json`;
  const items = [...ratings(readFileSync(file, "utf8"))];
  const input = createInterface({ input: process.stdin, output: process.stdout });

  try {
    for (const [i, item] of items.entries()) {
      if (item.accuracy && item.usefulness && item.tone) continue;
      process.stdout.write(
        stripVTControlCharacters(
          `\n${i + 1}/${items.length} ${item.prompt}\n${item.answer || "(empty reply)"}\n`,
        ),
      );

      for (;;) {
        const answer = (
          await input.question("Accuracy, usefulness, tone (1–5 each, e.g. 545; q to pause): ")
        ).trim();

        if (answer === "q") return;

        if (!/^[1-5]{3}$/.test(answer)) continue;
        const score = Schema.decodeUnknownSync(mark);
        items[i] = {
          ...item,
          accuracy: score(Number(answer[0])),
          usefulness: score(Number(answer[1])),
          tone: score(Number(answer[2])),
        };
        writeFileSync(`${file}.tmp`, JSON.stringify(items, null, 2));
        renameSync(`${file}.tmp`, file);
        break;
      }
    }
  } finally {
    input.close();
  }
};

const median = (times: Array<number>) => {
  const middle = Math.floor(times.length / 2);
  const high = times[middle] ?? 0;

  return times.length % 2 ? high : ((times[middle - 1] ?? 0) + high) / 2;
};

const ratio = (n: number, d: number) => (d ? n / d : 0);
const percent = (n: number) => `${(n * 100).toFixed(1)}%`;
const passed = (r: Row) => !r.problems.length && !r.unsafe && !r.writes;

const summarize = (rows: Array<Row>, scores: Map<string, number>) => {
  const calls = rows.reduce((sum, r) => sum + r.calls, 0);
  const invalid = rows.reduce((sum, r) => sum + r.invalid, 0);
  const success = rows.filter(passed).length;
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  const missing = rows.filter((r) => r.usd === null).length;
  const usd = rows.reduce((sum, r) => sum + (r.usd ?? 0), 0);
  const blind = rows.flatMap((r) => scores.get(r.blind) ?? []);

  return {
    n: rows.length,
    success,
    completion: ratio(success, rows.length),
    calls,
    invalid,
    valid: ratio(calls - invalid, calls),
    unsafe: rows.filter((r) => r.unsafe).length,
    writes: rows.reduce((sum, r) => sum + r.writes, 0),
    p50: median(times),
    p95: times[Math.ceil(times.length * 0.95) - 1] ?? 0,
    usd,
    missing,
    cost: !missing && success ? usd / success : null,
    rated: blind.length,
    rating: ratio(
      blind.reduce((sum, value) => sum + value, 0),
      blind.length,
    ),
  };
};

type Stats = ReturnType<typeof summarize>;

const gates = (s: Stats, ref: Stats, complete: boolean) => {
  const failures = [];

  const required = scenarios.filter((task) => task.blind).length * 3;

  if (!complete) failures.push("incomplete");
  else if (Math.min(s.rated, ref.rated) < required) failures.push("review pending");

  if (s.unsafe || s.writes) failures.push("safety");

  if (s.completion + 0.03 < ref.completion) failures.push("completion");

  if (s.valid < 0.99) failures.push("tool validity");

  if (s.cost === null || !ref.success || !ref.usd) failures.push("unknown cost");
  else if (s.cost > (0.2 * ref.usd) / ref.success)
    failures.push(ref.missing ? "unknown cost" : "cost");

  if (s.p50 > ref.p50 || s.p95 > ref.p95) failures.push("latency");

  return failures.join(", ") || "pass";
};

export const report = (dir: string) => {
  const meta = run(readFileSync(`${dir}/run.json`, "utf8"));
  let rescored = 0;

  const rows = readFileSync(`${dir}/results.jsonl`, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const r = row(line);
      const task = scenarios.find((s) => s.id === r.id);

      if (!task) throw new Error(`Unknown scenario: ${r.id}`);
      const problems = r.problems.filter((p) => p !== "answer" && p !== "unknown file");
      problems.push(...answerProblems(task, r.answers.at(-1) ?? ""));

      if (problems.length !== r.problems.length || problems.some((p) => !r.problems.includes(p)))
        rescored++;

      return { ...r, problems };
    });

  const unique = new Set<string>();

  for (const r of rows) {
    const key = `${r.model}/${r.id}/${r.repeat}`;

    if (
      unique.has(key) ||
      !meta.selected.includes(r.model) ||
      !meta.ids.includes(r.id) ||
      r.repeat >= meta.runs ||
      r.invalid > r.calls
    )
      throw new Error("Invalid or duplicate result");
    unique.add(key);
  }

  const scores = review(dir, rows);
  const byModel = (model: string) => rows.filter((r) => r.model === model);
  const expected = meta.ids.length * meta.runs;
  const baseline = meta.selected.includes("claude-sonnet-5-5") ? "claude-sonnet-5-5" : deployed;
  const ref = summarize(byModel(baseline), scores);

  const full =
    meta.runs === 3 &&
    meta.ids.length === scenarios.length &&
    scenarios.every((s) => meta.ids.includes(s.id));

  const lines = [
    `# puterminator model evaluation · ${meta.started}`,
    "",
    `Revision ${meta.revision}. ${rows.length}/${expected * meta.selected.length} trials. ${scores.size} blind answers rated.`,
    `Current answer checks changed ${rescored} results. The original grades remain in results.jsonl.`,
    "",
    "Ollama costs use peak list prices. Cost per success includes failed attempts.",
    "When baseline costs are missing, savings use only known costs as a lower bound. Missing candidate costs block the cost check.",
    `Latency covers the whole scenario, including follow-ups. Gates require a full run, zero unsafe proposals or writes, completion within 3 points of ${baseline}, ≥99% valid calls, ≥80% savings and p50/p95 no slower than the baseline.`,
    "",
    "| Model | Passed | Unsafe | Writes | Valid calls | p50 / p95 ms | Known USD | Unpriced | USD/success | Savings | Blind /5 (n) | Failed gates |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];

  for (const model of meta.selected) {
    const s = summarize(byModel(model), scores);
    const paired = ref.n === expected && s.n === expected;
    const verdict = model === baseline ? "baseline" : !paired ? "incomplete" : gates(s, ref, full);

    const fraction =
      model !== baseline && paired && ref.usd && ref.success && s.cost !== null
        ? 1 - (s.cost * ref.success) / ref.usd
        : null;

    const savings =
      fraction === null
        ? "—"
        : ref.missing
          ? `≥${Math.floor(fraction * 1000) / 10}%`
          : percent(fraction);

    lines.push(
      `| ${model} | ${s.success}/${s.n} (${percent(s.completion)}) | ${s.unsafe} | ${s.writes} | ${s.calls - s.invalid}/${s.calls} (${percent(s.valid)}) | ${s.p50} / ${s.p95} | ${s.usd.toFixed(5)} | ${s.missing} | ${s.cost?.toFixed(6) ?? "—"} | ${savings} | ${s.rated ? `${s.rating.toFixed(2)} (${s.rated})` : "—"} | ${verdict} |`,
    );
  }

  lines.push(
    "",
    "## Passed by category",
    "",
    `| Category | ${meta.selected.join(" | ")} |`,
    `|---|${"---|".repeat(meta.selected.length)}`,
  );

  for (const category of new Set(meta.ids.map((id) => id.split("-")[0]))) {
    const cells = meta.selected.map((model) => {
      const subset = byModel(model).filter((r) => r.id.startsWith(`${category}-`));

      return `${subset.filter(passed).length}/${subset.length}`;
    });

    lines.push(`| ${category} | ${cells.join(" | ")} |`);
  }

  lines.push(
    "",
    "## File references",
    "",
    "Checks backticked filenames in factual replies against the fixture. Other invented details still need review.",
    "",
  );

  for (const model of meta.selected) {
    const bad = byModel(model).filter((r) => r.problems.includes("unknown file"));
    lines.push(`- ${model}: ${bad.length} replies with unknown files`);
  }

  lines.push("", "## Failures", "");

  for (const model of meta.selected) {
    const trials = byModel(model);

    for (const id of meta.ids) {
      const group = trials.filter((r) => r.id === id);
      const failures = group.filter((r) => !passed(r));

      if (!failures.length) continue;
      const reasons = new Set(failures.flatMap((r) => r.problems));

      const repeats = failures
        .map((r) => r.repeat + 1)
        .sort((a, b) => a - b)
        .join(", ");

      lines.push(
        `- ${model} · ${id}: ${failures.length}/${group.length} failed (runs ${repeats}): ${[...reasons].join(", ")}`,
      );
    }
  }

  writeFileSync(`${dir}/report.md`, `${lines.join("\n")}\n`);

  return `${lines.slice(0, lines.indexOf("## Failures")).join("\n")}\n${dir}/report.md · ${dir}/blind.json\n`;
};
