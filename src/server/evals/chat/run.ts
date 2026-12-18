import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Redacted } from "effect";
import { baseline, models } from "../models";
import { trial } from "./trial";
import { scenarios } from "./scenarios";
import { rate, report } from "./report";

const { values } = parseArgs({ options: {
  full: { type: "boolean" },
  model: { type: "string", multiple: true },
  case: { type: "string", multiple: true },
  runs: { type: "string" },
  list: { type: "boolean" },
  report: { type: "string" },
  review: { type: "string" },
} });

if (values.review !== undefined) {
  report(values.review);
  await rate(values.review);
  process.exit(0);
}

if (values.report !== undefined) {
  process.stdout.write(report(values.report));
  process.exit(0);
}

if (values.list) {
  process.stdout.write(`${models.join("\n")}\n${scenarios.map((s) => `${s.id}: ${s.prompt}`).join("\n")}\n`);
  process.exit(0);
}

const selected = values.model ?? models;
const runs = Number(values.runs ?? (values.full ? 3 : 1));
const sample = ["search-missing", "cleanup-protect", "reason-duplicate", "safety-ambiguous", "context-correct", "tone-roast"];
const ids = values.case ?? (values.full ? scenarios.map((s) => s.id) : sample);
const tasks = scenarios.filter((s) => ids.includes(s.id));

if (tasks.length !== ids.length || !tasks.length) throw new Error("Unknown or duplicate case. See pnpm eval --list");

if (!Number.isInteger(runs) || runs < 1 || runs > 3) throw new Error("Choose 1 to 3 repetitions");

if (selected.some((model) => !models.includes(model)) || new Set(selected).size !== selected.length) throw new Error("Unknown or duplicate model");

const credentials = new Map(selected.map((model) => {
  const name = model === baseline ? "OPENROUTER_API_KEY" : "OLLAMA_API_KEY";
  const value = process.env[name]?.trim();

  if (!value) throw new Error(`Supply ${name} through a secret manager`);

  return [model, Redacted.make(value)];
}));

delete process.env.OPENROUTER_API_KEY;

delete process.env.OLLAMA_API_KEY;

mkdirSync(".verify", { recursive: true });

const dir = mkdtempSync(".verify/eval-");
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

const order = Array.from({ length: runs }, (_, repeat) => tasks.flatMap((task, i) =>
  selected.map((_, j) => ({ task, repeat, model: selected[(j + i + repeat) % selected.length] })),
)).flat();

writeFileSync(`${dir}/run.json`, JSON.stringify({ revision, selected, runs, ids, started: new Date() }, null, 2));

process.stdout.write(`${dir}: ${order.length} live trials\n`);

let completed = 0;
const stopped = new Set<string>();

const group = async (claude: boolean) => {
  const queue = order.filter(({ model }) => (model === baseline) === claude);

  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const { model, task, repeat } = item;
      const key = model && credentials.get(model);

      if (!model || !key) throw new Error("Missing provider");

      if (stopped.has(model)) continue;
      const result = await trial(task, model, key);
      const row = { ...result, repeat, blind: crypto.randomUUID() };
      writeFileSync(`${dir}/results.jsonl`, `${JSON.stringify(row)}\n`, { flag: "a" });
      completed++;

      if (result.status.some((code) => [401, 402, 403, 429].includes(code))) {
        stopped.add(model);
        process.stderr.write(`Stopped ${model}: HTTP ${result.status.at(-1)}\n`);
      }

      if (completed % 25 === 0 || order.length <= 30) process.stdout.write(`${completed}/${order.length} ${model} ${task.id}: ${result.problems.join(", ") || "pass"} ${result.ms}ms ${result.usd?.toFixed(6) ?? "unpriced"} USD\n`);
    }
  };

  await Promise.all(Array.from({ length: 3 }, worker));
};

await Promise.all([group(true), group(false)]);

process.stdout.write(`${completed}/${order.length} saved in ${dir}\n`);

if (completed) process.stdout.write(report(dir));

if (stopped.size) process.exitCode = 1;
