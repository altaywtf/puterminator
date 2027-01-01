import { createEffectActor, createEffectLogic, setupEffect, waitFor } from "@xstate/effect";
import { Data, Effect, Schema } from "effect";

export class InferenceFailed extends Data.TaggedError("InferenceFailed")<{
  message: string;
  cause?: unknown;
}> {}

type Step = Effect.Effect<void, Error>;

export const inferenceRun = (
  recover: Step,
  request?: {
    readonly signal: AbortSignal;
    readonly reserve: Step;
    readonly dispatch: Step;
    readonly cancel: Step;
    readonly settle: Step;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      let failure: InferenceFailed | undefined;

      const actor = (step?: Step) =>
        createEffectLogic({
          effect: () =>
            (step ?? Effect.void).pipe(
              Effect.mapError((cause) => {
                failure ??= new InferenceFailed({
                  message: cause instanceof Error ? cause.message : "Inference failed",
                  cause,
                });

                return failure;
              }),
            ),
        });

      const machine = setupEffect({
        schemas: { context: Schema.Struct({}), events: { STOP: Schema.Struct({}) } },
        actors: {
          recover: actor(recover),
          reserve: actor(request?.reserve),
          dispatch: actor(request?.dispatch),
          cancel: actor(request?.cancel),
          settle: actor(request?.settle),
        },
      }).createMachine({
        id: "inference",
        context: {},
        initial: "recovering",
        states: {
          recovering: {
            invoke: {
              src: "recover",
              onDone: { target: request ? "checking" : "settled" },
              onError: { target: "unresolved" },
            },
          },
          checking: {
            invoke: {
              src: "reserve",
              onDone: { target: "streaming" },
              onError: { target: "blocked" },
            },
          },
          streaming: {
            invoke: {
              src: "dispatch",
              onDone: { target: "reconciling" },
              onError: { target: "reconciling" },
            },
            on: { STOP: { target: "stopping" } },
          },
          stopping: {
            invoke: {
              src: "cancel",
              onDone: { target: "reconciling" },
              onError: { target: "reconciling" },
            },
          },
          reconciling: {
            invoke: {
              src: "settle",
              onDone: { target: "settled" },
              onError: { target: "unresolved" },
            },
          },
          settled: { type: "final" },
          unresolved: { type: "final" },
          blocked: { type: "final" },
        },
      });

      const run = yield* createEffectActor(machine);
      const stop = () => run.send({ type: "STOP" });
      request?.signal.addEventListener("abort", stop, { once: true });

      const result = yield* waitFor(run, (snapshot) => snapshot.status === "done").pipe(
        Effect.ensuring(Effect.sync(() => request?.signal.removeEventListener("abort", stop))),
      );

      if (failure) return yield* failure;

      if (!result.matches("settled") || request?.signal.aborted)
        return yield* Effect.fail(new DOMException("Inference stopped", "AbortError"));
    }),
  );
