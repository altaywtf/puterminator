import { expect, it } from "vite-plus/test";
import { reviewPlan } from "./actions";

it("groups seasons across folders and keeps subtitles with an excluded show", () => {
  const plan = {
    id: "p",
    title: "rename media",
    media: { shows: { c1: "Anvor", c2: "ANVOR", c3: "Anvor 2011" }, skipped: [], totalSkipped: 0 },
    changes: [
      { id: "c1", op: "rename", path: "/one/a.mkv", to: "Anvor s01e01.mkv", bytes: 0 },
      { id: "c1s1", op: "rename", path: "/one/a.en.srt", to: "Anvor s01e01.en.srt", bytes: 0 },
      { id: "c2", op: "rename", path: "/two/b.mkv", to: "Anvor s02e01.mkv", bytes: 0 },
      { id: "c3", op: "rename", path: "/one/c.mkv", to: "Anvor 2011 s01e01.mkv", bytes: 0 },
      { id: "c4", op: "rename", path: "/one/d.mkv", to: "Haze 1995 720p.mkv", bytes: 0 },
    ],
  } as const;

  const review = reviewPlan({ expanded: ["plan.p.off.c1", "plan.p.off.c2"] }, plan);
  expect(review.hs.map((group) => group.title)).toEqual(["movies", "Anvor", "Anvor 2011"]);
  expect(review.hs[1]?.changes.map((c) => c.id)).toEqual(["c1", "c1s1", "c2"]);
  expect(review.exclude).toEqual(["c1", "c1s1", "c2"]);
  expect(reviewPlan({ expanded: ["plan.p.off.c1"] }, plan).exclude).toEqual(["c1", "c1s1"]);
});

it("leaves the wrapper and its contents untouched when its group is excluded", () => {
  const plan = {
    id: "p",
    title: "clean up downloads",
    changes: [
      { id: "c1", op: "move", path: "/Downloads/A", to: "/Movies/A", bytes: 0, items: 3 },
      { id: "c2", op: "trash", path: "/Downloads/A/sample", to: null, bytes: 1 },
      { id: "c3", op: "move", path: "/Downloads/A/movie", to: "/Movies/movie", bytes: 0 },
      { id: "c4", op: "trash", path: "/Downloads/AB/sample", to: null, bytes: 1 },
    ],
  } as const;

  const review = reviewPlan({ expanded: ["plan.p.hunkoff./Downloads/A"] }, plan);
  expect(review.picked.map((change) => change.id)).toEqual(["c4"]);
  expect(review.exclude).toEqual(["c1", "c2", "c3"]);
});
