import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Schema } from "effect";

const stamp =
  /^(?<start>\d{2}:[0-5]\d:[0-5]\d[,.]\d{3})\s+-->\s+(?<end>\d{2}:[0-5]\d:[0-5]\d[,.]\d{3})(?:\s.*)?$/;

const seconds = (value: string) => {
  const [hour = 0, minute = 0, second = 0] = value.replace(",", ".").split(":").map(Number);

  return hour * 3600 + minute * 60 + second;
};

export const cues = (srt: string) =>
  srt
    .replace(/^\uFEFF/, "")
    .replaceAll("\r\n", "\n")
    .trim()
    .split(/\n{2,}/)
    .map((block, i) => {
      const [id, time, ...lines] = block.trim().split("\n");
      const match = time?.match(stamp)?.groups;
      const duration = seconds(match?.end ?? "0") - seconds(match?.start ?? "0");
      const text = lines.join("\n").trim();

      if (!id || !/^\d+$/.test(id) || !match || duration <= 0 || !text || text.includes("-->"))
        throw new Error(`Invalid SRT cue ${i + 1}`);

      return { head: `${id}\n${time}`, duration, text };
    });

const visible = (s: string) => s.replaceAll(/<[^>]*>/g, "").trim();
const speakers = (s: string) => s.match(/^\s*[-–—]/gm)?.length ?? 0;

const italics = (s: string) =>
  s
    .match(/<\/?i>/gi)
    ?.join("")
    .toLowerCase() ?? "";

export const inspectSubtitle = (source: string, output: string) => {
  const original = cues(source);
  const translated = cues(output);

  if (
    original.length !== translated.length ||
    original.some((c, i) => c.head !== translated[i]?.head)
  )
    throw new Error("Cue count, index or time changed");

  const warnings = {
    unchanged: Array<number>(),
    speakers: Array<number>(),
    italics: Array<number>(),
    breaks: Array<number>(),
    fast: Array<number>(),
    wide: Array<number>(),
  };

  for (const [i, from] of original.entries()) {
    const to = translated[i]?.text ?? "";
    const text = visible(to);

    if (!text) throw new Error(`Empty translation at cue ${i + 1}`);

    if (visible(from.text) === text) warnings.unchanged.push(i + 1);

    if (speakers(from.text) !== speakers(to)) warnings.speakers.push(i + 1);

    if (italics(from.text) !== italics(to)) warnings.italics.push(i + 1);

    if (from.text.split("\n").length !== to.split("\n").length) warnings.breaks.push(i + 1);

    if (text.replaceAll("\n", " ").length / from.duration > 20) warnings.fast.push(i + 1);

    if (text.split("\n").some((line) => line.length > 42)) warnings.wide.push(i + 1);
  }

  const digest = createHash("sha256")
    .update(JSON.stringify([source, output]))
    .digest("hex");

  return { count: original.length, warnings, digest };
};

const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const manifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      selected: Schema.Array(Schema.String),
      sources: natural,
      runs: natural,
    }),
  ),
);

const row = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      blind: Schema.String.check(Schema.isUUID()),
      source: natural,
      repeat: natural,
      model: Schema.String,
      ms: natural,
      status: Schema.Array(natural),
      usd: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
      error: Schema.NullOr(Schema.String),
    }),
  ),
);

const score = Schema.NullOr(Schema.Literals([1, 2, 3, 4, 5]));

const reviews = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        blind: Schema.String,
        digest: Schema.String,
        source: natural,
        meaning: score,
        naturalness: score,
        notes: Schema.String,
      }),
    ),
  ),
);

export const subtitleReport = (dir: string) => {
  const read = (name: string) => readFileSync(`${dir}/${name}`, "utf8");
  const { selected, sources, runs } = manifest(read("run.json"));
  const seen = new Set<string>();

  const rows = read("results.jsonl")
    .trim()
    .split("\n")
    .map((line) => {
      const r = row(line);

      if (!selected.includes(r.model) || r.source >= sources || r.repeat >= runs)
        throw new Error("Unexpected trial");

      const trial = JSON.stringify([r.model, r.source, r.repeat]);

      if (seen.has(r.blind) || seen.has(trial)) throw new Error("Duplicate trial");
      seen.add(r.blind);
      seen.add(trial);

      if (r.error !== null) return { ...r, check: null };
      const input = read(`source-${r.source}.srt`);
      const output = read(`${r.blind}.srt`);

      try {
        return { ...r, check: inspectSubtitle(input, output) };
      } catch (error) {
        return {
          ...r,
          check: null,
          error: error instanceof Error ? error.message : "invalid output",
        };
      }
    });

  const sheet = `${dir}/blind.json`;
  const saved = existsSync(sheet) ? reviews(read("blind.json")) : [];

  const items = rows
    .flatMap(({ blind, source, check }) => {
      if (!check) return [];
      const digest = check.digest;
      const existing = saved.find((s) => s.blind === blind);

      if (existing && (existing.source !== source || existing.digest !== digest))
        throw new Error("Mismatched review");

      return [existing ?? { blind, source, digest, meaning: null, naturalness: null, notes: "" }];
    })
    .sort((a, b) => a.blind.localeCompare(b.blind));

  if (
    new Set(saved.map((s) => s.blind)).size !== saved.length ||
    saved.some((s) => !items.some((i) => i.blind === s.blind && i.source === s.source))
  )
    throw new Error("Mismatched review");

  if (!existsSync(sheet) || saved.length !== items.length)
    writeFileSync(sheet, JSON.stringify(items, null, 2));

  const lines = [
    "# English → Turkish subtitles",
    "",
    `${rows.length}/${selected.length * runs * sources} trials recorded. ${items.filter((i) => i.meaning && i.naturalness).length}/${items.length} timed files reviewed.`,
    "Times include all translation batches and repairs. Cost includes failures. Ollama uses list prices.",
    "",
    "| Model | Timed files | Cues | Requests | Seconds | USD | Unchanged | Speaker / italic / break changes | >20 chars/s | >42 chars/line | Meaning / naturalness (n) |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];

  for (const model of selected) {
    const group = rows.filter((r) => r.model === model);
    const sum = (f: (r: (typeof group)[number]) => number) => group.reduce((n, r) => n + f(r), 0);

    const marks = items.filter(
      (i) => i.meaning && i.naturalness && group.some((r) => r.blind === i.blind),
    );

    const mean = (k: "meaning" | "naturalness") =>
      marks.length ? (marks.reduce((n, r) => n + (r[k] ?? 0), 0) / marks.length).toFixed(2) : "—";

    const usd =
      !group.length || group.some((r) => r.usd === null)
        ? "unknown"
        : sum((r) => r.usd ?? 0).toFixed(6);

    const warnings = (key: keyof ReturnType<typeof inspectSubtitle>["warnings"]) =>
      sum((r) => r.check?.warnings[key].length ?? 0);

    lines.push(
      `| ${model} | ${group.filter((r) => r.check).length}/${group.length} | ${sum((r) => r.check?.count ?? 0)} | ${sum((r) => r.status.length)} | ${(sum((r) => r.ms) / 1000).toFixed(2)} | ${usd} | ${warnings("unchanged")} | ${warnings("speakers")} / ${warnings("italics")} / ${warnings("breaks")} | ${warnings("fast")} | ${warnings("wide")} | ${mean("meaning")} / ${mean("naturalness")} (${marks.length}) |`,
    );
  }

  lines.push(
    "",
    "Timed files have identical cue numbers and timestamps. Warnings need review: names can stay unchanged and line breaks can move.",
    "",
  );
  writeFileSync(`${dir}/checks.json`, JSON.stringify(rows, null, 2));
  writeFileSync(`${dir}/report.md`, lines.join("\n"));

  return lines.join("\n");
};
