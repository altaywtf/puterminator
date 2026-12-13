import { expect, it } from "vitest";
import { reviewPlan } from "./actions";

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