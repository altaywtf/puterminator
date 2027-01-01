import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { inspectSubtitle, subtitleReport } from "./report";

const source =
  "1\n00:00:01,000 --> 00:00:02,000\n- <i>Who?</i>\n- Lee.\n\n2\n00:00:03,000 --> 00:00:05,000\nLee!";

const target = source.replace("Who?", "Kim?");

it("rejects even a millisecond of drift, changed numbering, missing cues and invisible translations", () => {
  expect(inspectSubtitle(source, target.replaceAll("\n", "\r\n"))).toMatchObject({
    count: 2,
    warnings: { unchanged: [2], speakers: [], italics: [], breaks: [] },
  });

  for (const broken of [
    target.replace("01,000", "01,001"),
    target.replace(/^1/, "2"),
    target.split("\n\n")[0] ?? "",
    target.replace("Lee!", "<i></i>"),
  ]) {
    expect(() => inspectSubtitle(source, broken)).toThrow();
  }
});

it("flags readability and formatting separately from alignment", () => {
  const long = target.replace("- <i>Kim?</i>\n- Lee.", "a".repeat(43));
  expect(inspectSubtitle(source, long).warnings).toEqual({
    unchanged: [2],
    speakers: [1],
    italics: [1],
    breaks: [1],
    fast: [1],
    wide: [1],
  });
});

it("keeps failed translations in the denominator and binds masked scores to their subtitle files", () => {
  const dir = mkdtempSync(join(tmpdir(), "subtitles-"));

  try {
    const blind = randomUUID();

    const base = {
      model: "candidate",
      source: 0,
      repeat: 0,
      ms: 100,
      status: [200],
      error: null,
      usd: 0.01,
      blind,
    };

    const failure = { ...base, repeat: 1, blind: randomUUID(), error: "skipped", usd: null };
    writeFileSync(
      `${dir}/run.json`,
      JSON.stringify({ selected: ["candidate"], sources: 1, runs: 2 }),
    );
    writeFileSync(`${dir}/results.jsonl`, [base, failure].map((r) => JSON.stringify(r)).join("\n"));
    writeFileSync(`${dir}/source-0.srt`, source);
    writeFileSync(`${dir}/${blind}.srt`, target);
    expect(subtitleReport(dir)).toContain("candidate | 1/2 | 2 | 2 | 0.20 | unknown");
    const sheet = readFileSync(`${dir}/blind.json`, "utf8");
    expect(sheet).not.toContain("candidate");
    expect(sheet).not.toContain(failure.blind);
    writeFileSync(
      `${dir}/blind.json`,
      sheet
        .replace('"meaning": null', '"meaning": 5')
        .replace('"naturalness": null', '"naturalness": 4'),
    );
    expect(subtitleReport(dir)).toContain("5.00 / 4.00 (1)");
    writeFileSync(`${dir}/${blind}.srt`, source);
    expect(() => subtitleReport(dir)).toThrow("Mismatched review");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
