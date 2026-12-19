import { expect, it } from "vitest";
import { blockedBy } from "./credits";

it.each([
  { now: Date.UTC(2026, 11, 31, 23, 59), until: "2027-01-01" },
  { now: Date.UTC(2028, 1, 29, 23, 59), until: "2028-03-01" },
])("stops at and above the account cap until $until UTC", ({ now, until }) => {
  expect(blockedBy({ now, used: 999, cap: 1000 })).toBeNull();
  expect(blockedBy({ now, used: 1000, cap: 1000 })).toEqual({ reason: "out", until });

  for (const cap of [1, 2]) {
    for (const used of [0, 1, 2, 3]) {
      expect(blockedBy({ now, used, cap }), `used ${used} of ${cap}`).toEqual(used >= cap ? { reason: "out", until } : null);
    }
  }
});
