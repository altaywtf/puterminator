import type * as Cloudflare from "@alchemy.run/cloudflare";
import { Plugin } from "@opencode/plugin";
import type { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import { Data, Effect, Predicate, Schema } from "effect";
import type { Redacted } from "effect";
import { OLLAMA_MODEL, ollamaCharge, ollamaMessages } from "./ollama";
import { MessageParam } from "../../shared/contract";
import { generationID, rejected } from "./router";

const permissions = [{ action: "*", resource: "*", effect: "deny" }] as const;
const location = { directory: "/" };
const model = { providerID: "anthropic", id: "claude-sonnet-5-5" };
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(MessageParam));

export type Snapshot = {
  readonly generation: number;
  readonly first: number;
  readonly rows: ReadonlyArray<string>;
};

class SdkFailure extends Data.TaggedError("SdkFailure")<{ operation: string; cause: unknown }> {}

export const sdkCall = <A>(
  operation: keyof ReturnType<typeof inferenceHost>,
  run: () => Promise<A>,
) => Effect.tryPromise({ try: run, catch: (cause) => new SdkFailure({ operation, cause }) });

type Provider =
  | { kind: "ollama"; key: Redacted.Redacted<string> }
  | { kind: "fake"; messages: (body: string, signal: AbortSignal) => Promise<Response> };

export const inferenceHost = (
  state: Cloudflare.DurableObjectState["Service"]["raw"],
  provider: Provider,
) => {
  const storage = state.storage;
  let host: Promise<OpenCodeWorkerd.Interface> | undefined;

  type Grant = {
    readonly abort: AbortController;
    readonly body: string;
    readonly reply: (response: Response) => void;
    readonly identified: PromiseWithResolvers<void>;
    dispatched: boolean;
  };

  const requests = new Map<string, Grant>();
  const active = new Map<string, Grant>();

  const route = async (request: Request) => {
    const url = new URL(request.url);

    if (
      url.origin !== "https://api.anthropic.com" ||
      url.pathname !== "/v1/messages" ||
      request.method !== "POST"
    )
      return new Response(null, { status: 403 });
    const body = decode(await request.text());
    const last: unknown = Array.isArray(body.messages) ? body.messages.at(-1) : null;

    const key = JSON.stringify(last)
      .match(/grant-[a-f0-9-]{36}/g)
      ?.at(-1);

    const grant = key && requests.get(key);

    if (!grant || !key || grant.abort.signal.aborted) return new Response(null, { status: 403 });
    requests.delete(key);
    grant.dispatched = true;

    try {
      await storage.put("receipt", { key, generation: null });
      const ollama = provider.kind === "ollama";

      let response = ollama
        ? await ollamaMessages(provider.key, grant.body, OLLAMA_MODEL)
        : await provider.messages(grant.body, grant.abort.signal);

      if (ollama && response.ok) {
        response = new Response(response.body, {
          headers: { "content-type": "text/event-stream", "x-generation-id": `gen-ollama-${key}` },
        });
      }

      const generation = (await rejected(response)) ? "unused" : await generationID(response);
      await storage.put("receipt", { key, generation });

      if (ollama && response.ok) {
        state.waitUntil(
          ollamaCharge(response.clone()).then((units) =>
            state.blockConcurrencyWhile(async () => {
              const last = await storage.get<{ key: string }>("receipt");

              if (last?.key === key) await storage.put("receipt", { key, generation, units });
            }),
          ),
        );
      }

      grant.reply(response.clone());

      return response;
    } finally {
      grant.identified.resolve();
    }
  };

  const createHost = async () => {
    const { OpenCodeWorkerd } = await import("@opencode/sdk/workerd");

    return OpenCodeWorkerd.create({
      storage,
      log: { emit: () => undefined },
      config: { providers: { anthropic: { settings: { apiKey: "internal" } } } },
      plugins: [
        Plugin.define({
          id: "application-only",
          async setup(ctx) {
            await ctx.session.hook("http.request", async (event) => {
              event.response =
                event.kind === "generate"
                  ? await route(event.request)
                  : new Response(null, { status: 403 });
            });
            await ctx.session.hook("retry", (event) => {
              event.decision = { retry: false };
            });
            await ctx.tool.transform((tools) => {
              for (const tool of tools.list()) tools.remove(tool.id);
            });
          },
        }),
      ],
      fetch: async () => new Response(null, { status: 403 }),
    });
  };

  const start = () => (host ??= createHost());

  const migrate = async (snapshot: Snapshot, grant?: { key: string; sequence: number }) => {
    const result = await state.blockConcurrencyWhile(async () => {
      const floor = (await storage.get<number>("generation")) ?? 0;

      if (snapshot.generation < floor) return new Error("Expired history");

      if (grant) {
        if (grant.sequence <= ((await storage.get<number>("sequence")) ?? 0))
          return new Error("Duplicate dispatch");
        await storage.put({
          sequence: grant.sequence,
          receipt: { key: grant.key, generation: "unused" },
        });
      }

      const sdk = await start();
      const id = `ses_puterminator${snapshot.first}`;

      if ((await storage.get("thread")) === id) return id;
      const time = { created: Date.now(), updated: Date.now() };

      const messages = snapshot.rows.map((row, index) => {
        const message = decodeMessage(row);

        const text = Predicate.isString(message.content)
          ? message.content
          : message.content
              .flatMap((block) =>
                block.type === "text" && Predicate.isString(block.text) ? [block.text] : [],
              )
              .join("\n");

        const common = {
          id: `msg_puterminator${snapshot.first}_${index}`,
          time: { created: time.created },
        };

        if (message.role === "user") return { ...common, type: "user", text };

        return {
          ...common,
          type: "assistant",
          agent: "build",
          model,
          content: [{ type: "text", text }],
          finish: "stop",
          time: { ...common.time, completed: time.created },
        };
      });

      try {
        await sdk.experimental.session.import({
          info: {
            id,
            title: "puterminator",
            location,
            projectID: "global",
            permissions,
            time,
            model,
            cost: 0,
            tokens,
          },
          messages,
          location,
        });
      } catch (cause) {
        await sdk.sessions.get({ sessionID: id }).catch(() => {
          throw cause;
        });
      }

      await storage.put("thread", id);

      return id;
    });

    if (result instanceof Error) throw result;

    return result;
  };

  const send = async (key: string, body: string, snapshot: Snapshot, sequence: number) => {
    const abort = new AbortController();

    return new Promise<Response>((resolve, reject) => {
      if (active.has(key)) throw new Error("Duplicate dispatch");

      const grant = {
        abort,
        body,
        reply: resolve,
        identified: Promise.withResolvers<void>(),
        dispatched: false,
      };

      active.set(key, grant);

      const run = async () => {
        try {
          const sessionID = await migrate(snapshot, { key, sequence });
          const sdk = await start();
          abort.signal.throwIfAborted();
          requests.set(key, grant);
          await sdk.sessions.generate({ sessionID, prompt: key }, { signal: abort.signal });
          reject(new Error("No authorized provider dispatch"));
        } catch (cause) {
          reject(cause);
        } finally {
          grant.identified.resolve();
          requests.delete(key);
          active.delete(key);
        }
      };

      state.waitUntil(run());
    });
  };

  const erase = (generation: number, keepReceipt: boolean) =>
    state.blockConcurrencyWhile(async () => {
      if (((await storage.get<number>("generation")) ?? 0) >= generation) return;

      for (const grant of active.values()) grant.abort.abort();
      requests.clear();

      if (host) await (await host).close();
      host = undefined;
      const last = keepReceipt ? await storage.get("receipt") : null;
      await Promise.all([storage.deleteAll(), storage.put({ generation, receipt: last ?? null })]);
    });

  const receipt = async (key: string, sequence?: number) =>
    state.blockConcurrencyWhile(async () => {
      const last = await storage.get<{ key: string; generation: string | null }>("receipt");

      const grant = active.get(key);

      if (grant && !grant.abort.signal.aborted && last?.generation === "unused") return null;

      if (last?.key === key) return last.generation;

      if (sequence !== undefined && sequence > ((await storage.get<number>("sequence")) ?? 0)) {
        await storage.put({ sequence, receipt: { key, generation: "unused" } });

        return "unused";
      }

      return null;
    });

  const cancel = async (key: string) => {
    const grant = active.get(key);

    if (!grant) return;

    if (grant.dispatched) {
      const timeout = AbortSignal.timeout(5000);
      await Promise.race([
        grant.identified.promise,
        new Promise<void>((resolve) => {
          timeout.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    }

    grant.abort.abort();
  };

  const forgetReceipt = (key: string) =>
    state.blockConcurrencyWhile(async () => {
      const last = await storage.get<{ key: string }>("receipt");

      if (last?.key === key) await storage.delete("receipt");
    });

  const ollamaUsage = async (key: string) => {
    const last = await storage.get<{ key: string; units?: number }>("receipt");

    return last?.key === key ? (last.units ?? null) : null;
  };

  return { migrate, erase, send, receipt, cancel, forgetReceipt, ollamaUsage };
};
