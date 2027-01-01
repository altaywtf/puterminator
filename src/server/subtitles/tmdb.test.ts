import { Effect, Logger, Redacted } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { makeTmdb } from "./tmdb";

const capture = (fetchImpl: typeof fetch) => {
  const logs: Array<{ readonly level: string; readonly message: unknown }> = [];

  const logger = Logger.make((options) => {
    logs.push({ level: options.logLevel, message: options.message });
  });

  const tmdb = makeTmdb(Redacted.make("secret-tmdb-token"), fetchImpl);

  return Effect.runPromise(
    tmdb.facts({ title: "Haze", year: 1995 }, "tt0001").pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.map((facts) => ({ facts, logs })),
    ),
  );
};

describe("tmdb", () => {
  it("logs a warning on non-OK HTTP status and falls back to null", async () => {
    const fetchImpl: typeof fetch = async () => new Response("Unauthorized", { status: 401 });
    const { facts, logs } = await capture(fetchImpl);

    expect(facts).toBeNull();
    expect(logs).toContainEqual({
      level: "Warn",
      message: ["tmdb non-ok response", { path: "/find/tt0001", status: 401 }],
    });
    expect(JSON.stringify(logs)).not.toContain("secret-tmdb-token");
  });

  it("logs a warning on network failure and falls back to null", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error("connection reset");
    };

    const { facts, logs } = await capture(fetchImpl);

    expect(facts).toBeNull();
    expect(logs).toContainEqual({
      level: "Warn",
      message: ["tmdb request failed", { path: "/find/tt0001", error: "connection reset" }],
    });
  });
});
