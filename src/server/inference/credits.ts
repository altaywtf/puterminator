import type { Blocked } from "../../shared/contract";

export const blockedBy = ({
  now,
  used,
  cap,
}: {
  now: number;
  used: number;
  cap: number;
}): Blocked | null => {
  if (used < cap) return null;
  const d = new Date(now);
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));

  return { reason: "out", until: next.toISOString().slice(0, 10) };
};
