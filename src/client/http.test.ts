import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { vi } from "vite-plus/test";
import { getJson } from "./http";

it.effect("interrupting a lookup aborts its fetch", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<AbortSignal | null | undefined>();
    vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
      Deferred.doneUnsafe(started, Effect.succeed(init.signal));

      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("stopped")));
      });
    });

    try {
      const fiber = yield* Effect.forkChild(getJson("/api/me"));
      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      assert.isTrue(signal?.aborted);
    } finally {
      vi.unstubAllGlobals();
    }
  }),
);
