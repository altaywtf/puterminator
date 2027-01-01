import { expect, it } from "vite-plus/test";
import { blockedBy } from "./credits";

it.each([
  { now: Date.UTC(2026, 11, 31, 23, 59), until: "2027-01-01" },
  { now: Date.UTC(2028, 1, 29, 23, 59), until: "2028-03-01" },
])("stops at and above the account cap until $until UTC", ({ now, until }) => {
  const blocked = { reason: "out", until };

  expect(blockedBy({ now, used: 999, cap: 1000 })).toBeNull();
  expect(blockedBy({ now, used: 1000, cap: 1000 })).toEqual(blocked);
  expect(blockedBy({ now, used: 1001, cap: 1000 })).toEqual(blocked);
});
