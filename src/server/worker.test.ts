import { getWorkerExport } from "alchemy/Workers/Worker";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect, it } from "vite-plus/test";
import entrypoint from "./worker";

it("can initialize Inference before any user object runs in the isolate", async () => {
  const worker = getWorkerExport<{ constructor: unknown }>(
    { entrypoint, stack: { name: "Puterminator", stage: "prod" }, exportName: "Inference" },
    {
      platform: FetchHttpClient.layer,
      env: Effect.succeed({
        Puterminator: { getByName: () => {} },
        Inference: { getByName: () => {} },
        PUTIO_CLIENT_ID: "fixture",
        PUTIO_CLIENT_SECRET: "fixture",
        SESSION_SECRET: "s".repeat(32),
        TOKEN_ENCRYPTION_KEY: btoa("t".repeat(32)),
        OLLAMA_API_KEY: "k".repeat(64),
      }),
    },
  );

  const built = await worker.build(() => {});

  expect(built.export).toHaveProperty("kind", "durableObject");
  expect(Effect.isEffect(built.export.constructor)).toBe(true);
});
