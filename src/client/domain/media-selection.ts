import { Option, Schema } from "effect";
import type { Plan } from "../../shared/actions";

const storageKey = (plan: string) => `puterminator.media.${plan}`;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

export const exclusionKey = (plan: string, id: string) => `plan.${plan}.off.${id}`;

export const selectMedia = (
  expanded: ReadonlyArray<string>,
  change: { plan: string; ids: ReadonlyArray<string>; selected: boolean },
) => {
  const keys = new Set(expanded);

  for (const id of change.ids) {
    const key = exclusionKey(change.plan, id);

    if (change.selected) keys.delete(key);
    else keys.add(key);
  }

  return [...keys];
};

export const savedExclusions = (plan: Plan) => {
  try {
    const raw = sessionStorage.getItem(storageKey(plan.id));

    if (!raw) return [];
    const excluded = new Set(Option.getOrElse(decode(raw), () => []));

    return plan.changes.flatMap(({ id }) => (excluded.has(id) ? [id] : []));
  } catch {
    return [];
  }
};

export const saveExclusions = (plan: string, ids: ReadonlyArray<string>) => {
  const key = storageKey(plan);

  if (ids.length) sessionStorage.setItem(key, JSON.stringify(ids));
  else sessionStorage.removeItem(key);
};
