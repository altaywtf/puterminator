import { Clock, Effect, Exit, Semaphore } from "effect";
import { sendAndAwait, waitFor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { isWaiting, ruleAccepts } from "./rule-machine";
import type { ruleMachine, RuleSnapshot } from "./rule-machine";

export interface RuleSchedule {
  readonly set: (rule: string, at: number, due: number, progress?: number) => Effect.Effect<void>;
  readonly cancel: (rule: string) => Effect.Effect<void>;
}

type Actor = EffectActor<typeof ruleMachine>;

export const BUSY_RETRY_MS = 5 * 60_000;

export const ruleAlarms = (schedule: RuleSchedule, rules: ReadonlyMap<string, RuleSnapshot>) =>
  Effect.gen(function* () {
    const writes = yield* Semaphore.make(1);
    const serial = writes.withPermits(1);

    const cancel = (id: string) =>
      serial(
        Effect.suspend(() =>
          rules.get(id)?.matches("active") ? Effect.void : schedule.cancel(id),
        ),
      );

    const approve = (actor: Actor, preview: string) =>
      serial(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const rule = actor.getSnapshot();
          const event = { type: "APPROVE", preview, now } as const;

          if (!ruleAccepts(rule, event)) return;
          const armed = yield* Effect.exit(schedule.set(rule.context.id, now, now));

          if (Exit.isFailure(armed))
            return yield* Effect.logError("couldn’t arm a rule's first run", armed.cause);
          yield* sendAndAwait(actor, event).pipe(Effect.orDie);
        }),
      );

    const retry = (id: string, retryAt: number) =>
      serial(
        Effect.suspend(() =>
          rules.get(id)?.matches({ active: "checking" })
            ? schedule.set(id, retryAt, retryAt)
            : Effect.void,
        ),
      );

    const deliver = (actor: Actor, due: number) =>
      serial(
        Effect.gen(function* () {
          const rule = actor.getSnapshot();

          if (!rule.matches("active")) return false;
          const { id, nextAt } = rule.context;
          const now = yield* Clock.currentTimeMillis;
          const event = { type: "DUE", due, now } as const;

          if (!ruleAccepts(rule, event)) {
            if (nextAt !== null)
              yield* schedule.set(
                id,
                Math.max(nextAt, isWaiting(rule) ? now : now + BUSY_RETRY_MS),
                nextAt,
              );

            return false;
          }

          const checking = yield* sendAndAwait(actor, event).pipe(Effect.orDie);
          const next = checking.context.nextAt;

          if (next !== null) yield* schedule.set(id, next, next, next);

          return true;
        }),
      ).pipe(
        Effect.flatMap((started) =>
          started
            ? waitFor(actor, (s) => !s.matches({ active: "checking" })).pipe(Effect.ignore)
            : Effect.void,
        ),
      );

    return { approve, cancel, deliver, retry };
  });
