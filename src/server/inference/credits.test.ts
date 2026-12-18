import { expect, it } from "vitest";
import { blockedBy } from "./credits";

it("stops at the account cap until the first of the next UTC month", () => {
  const now = Date.UTC(2026, 11, 31, 23, 59);
  expect(blockedBy({ now, used: 999, cap: 1000 })).toBeNull();
  expect(blockedBy({ now, used: 1000, cap: 1000 })).toEqual({ reason: "out", until: "2027-01-01" });
});
