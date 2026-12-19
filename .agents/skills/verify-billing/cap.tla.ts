import { blockedBy } from "../../../src/server/inference/credits.ts";

type Month = "february" | "december";
let month: Month = "february";
let used = 0;
let cap = 1;

export const sample = (period: Month, usage: 0 | 1 | 2 | 3, limit: 1 | 2) => {
  month = period;
  used = usage;
  cap = limit;
};

export const respectsCap = () => {
  const now = month === "february" ? Date.UTC(2028, 1, 29, 23, 59) : Date.UTC(2026, 11, 31, 23, 59);
  const block = blockedBy({ now, used, cap });
  if (used < cap) return block === null;
  return block?.reason === "out" && block.until === (month === "february" ? "2028-03-01" : "2027-01-01");
};
