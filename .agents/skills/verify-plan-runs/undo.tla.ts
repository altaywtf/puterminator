import { undoChanges } from "../../../src/server/plans/changes.ts";

type Outcome = "done" | "lost" | "rejected";
let video: Outcome = "done";
let subtitle: Outcome = "done";

export const settle = (main: Outcome, sidecar: Outcome) => {
  video = main;
  subtitle = sidecar;
};

const step = (change: string, outcome: Outcome) => ({
  change,
  state: outcome === "done" ? "done" as const : "failed" as const,
  error: outcome === "done" ? null : outcome,
  maybeApplied: outcome === "lost",
});

export const undoCoversPossibleWrites = () => {
  const undo = undoChanges({
    id: "p",
    title: "Move",
    changes: [
      { id: "c1", op: "move", path: "/a.mkv", to: "/M/a.mkv", bytes: 0 },
      { id: "c1s1", op: "move", path: "/a.srt", to: "/M/a.srt", bytes: 0 },
    ],
    steps: [step("c1", video), step("c1s1", subtitle)],
  });
  const expected = [video === "rejected" ? "" : "c1", subtitle === "rejected" ? "" : "c1s1"];
  return undo.map((change) => change.id).join(",") === expected.filter(Boolean).join(",");
};
