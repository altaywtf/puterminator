import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";
import {
  listAll,
  PutioRateLimited,
  PutioUnauthorized,
  putioLayer,
  stepMessage,
  trashFile,
} from "./putio";
import { file, makeFakePutio } from "../testing/fake-putio";

const T0 = Date.UTC(2026, 9, 29);
const library = Array.from({ length: 5 }, (_, i) => file(i + 1, 0, `f${i + 1}.mkv`, "VIDEO", 1));

const waitForFakeFetch = Effect.promise(
  () =>
    new Promise((r) => {
      setTimeout(r, 20);
    }),
);

const scan = (fake: ReturnType<typeof makeFakePutio>, advance: number) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);

      const fiber = yield* Effect.forkChild(
        listAll.pipe(Effect.provide(putioLayer("tok", fake.fetch))),
      );

      yield* waitForFakeFetch;
      yield* TestClock.adjust(advance);

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

describe("put.io scan", () => {
  it("reads every file flat: parent_id=-1, 2,000 per page, then the cursor", async () => {
    const fake = makeFakePutio({ files: library, pageSize: 2 });
    const exit = await scan(fake, 0);
    expect(Exit.isSuccess(exit) && exit.value.map((f) => f.id)).toEqual([1, 2, 3, 4, 5]);
    const [first, ...rest] = fake.log;
    expect(first?.url.pathname).toBe("/v2/files/list");
    expect(Object.fromEntries(first?.url.searchParams ?? [])).toEqual({
      parent_id: "-1",
      per_page: "2000",
      hidden: "1",
    });
    expect(first?.method).toBe("GET");
    expect(rest.map((r) => [r.method, r.url.pathname, r.body.get("cursor")])).toEqual([
      ["POST", "/v2/files/list/continue", "c2"],
      ["POST", "/v2/files/list/continue", "c4"],
    ]);
  });
});

describe("put.io 429", () => {
  it("waits until x-ratelimit-reset when it is near, then goes on", async () => {
    const fake = makeFakePutio({
      files: library,
      pageSize: 2,
      rateLimitContinue: { times: 1, resetAt: T0 / 1000 + 3 },
    });

    const exit = await scan(fake, 3000);
    expect(Exit.isSuccess(exit) && exit.value.length).toBe(5);
    expect(fake.log.filter((r) => r.url.pathname === "/v2/files/list/continue")).toHaveLength(3);
  });

  it("does not sleep before the reset time", async () => {
    const fake = makeFakePutio({
      files: library,
      pageSize: 2,
      rateLimitContinue: { times: 1, resetAt: T0 / 1000 + 3 },
    });

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);

        const fiber = yield* Effect.forkChild(
          listAll.pipe(Effect.provide(putioLayer("tok", fake.fetch))),
        );

        yield* waitForFakeFetch;
        yield* TestClock.adjust(2000);
        yield* waitForFakeFetch;
        const done = fiber.pollUnsafe();
        yield* Fiber.interrupt(fiber);

        return done;
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(exit).toBeUndefined();
  });

  it("fails with PutioRateLimited when the reset is far away, without waiting", async () => {
    const fake = makeFakePutio({
      files: library,
      pageSize: 2,
      rateLimitContinue: { times: 1, resetAt: T0 / 1000 + 600 },
    });

    const exit = await scan(fake, 0);
    expect(exit).toEqual(Exit.fail(new PutioRateLimited({ retryAfterMs: 600_000 })));
    expect(fake.log.filter((r) => r.url.pathname === "/v2/files/list/continue")).toHaveLength(1);
  });

  it("tells a rate-limited write when put.io's window refills, without retrying it", async () => {
    let calls = 0;

    const limited: typeof fetch = async () => {
      calls++;

      return new Response(
        JSON.stringify({ status: "ERROR", error_type: "RATE_LIMITED", status_code: 429 }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-reset": String(T0 / 1000 + 600),
            "x-ratelimit-limit": "1000",
            "x-ratelimit-remaining": "0",
          },
        },
      );
    };

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);

        return yield* trashFile(7).pipe(Effect.provide(putioLayer("tok", limited)));
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(exit).toEqual(Exit.fail(new PutioRateLimited({ retryAfterMs: 600_000 })));
    expect(stepMessage(new PutioRateLimited({ retryAfterMs: 600_000 }))).toBe(
      "put.io rate limit; retry in about 10 minutes",
    );
    expect(calls).toBe(1);
  });

  it("maps 401 to PutioUnauthorized", async () => {
    const exit = await scan(makeFakePutio({ files: library, pageSize: 2, unauthorized: true }), 0);
    expect(exit).toEqual(Exit.fail(new PutioUnauthorized({ status: 401 })));
  });
});
