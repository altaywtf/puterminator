import type * as Cloudflare from "@alchemy.run/cloudflare";
import { Plugin } from "@opencode/plugin";
import { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import { Predicate, Schema } from "effect";
import { MessageParam } from "../shared/contract";

const permissions = [{ action: "*", resource: "*", effect: "deny" }] as const;
const location = { directory: "/" };
const model = { providerID: "anthropic", id: "claude-sonnet-4-6" };
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(MessageParam));

export type Snapshot = {
  readonly generation: number;
  readonly first: number;
  readonly rows: ReadonlyArray<string>;
};

export const inferenceHost = (state: Cloudflare.DurableObjectState["Service"]["raw"], dispatch: (body: string, signal: AbortSignal) => Promise<Response>) => {
  const storage = state.storage;
  let host: Promise<OpenCodeWorkerd.Interface> | undefined;
  const requests = new Map<string, { readonly abort: AbortController; readonly body: string; readonly reply: (response: Response) => void }>();

  const route = async (request: Request) => {
    const url = new URL(request.url);

    if (url.origin !== "https://api.anthropic.com" || url.pathname !== "/v1/messages" || request.method !== "POST") return new Response(null, { status: 403 });
    const body = decode(await request.text());
    const last: unknown = Array.isArray(body.messages) ? body.messages.at(-1) : null;
    const key = JSON.stringify(last).match(/grant-[a-f0-9-]{36}/g)?.at(-1);
    const grant = key && requests.get(key);

    if (!grant || !key || grant.abort.signal.aborted) return new Response(null, { status: 403 });
    requests.delete(key);

    const response = await dispatch(grant.body, grant.abort.signal).catch((cause: unknown) => {
      grant.reply(new Response(null, { status: 502 }));
      throw cause;
    });

    const generation = response.headers.get("x-generation-id");

    if (generation && !grant.abort.signal.aborted) await storage.put("receipt", { key, generation });
    grant.reply(response.clone());

    return response;
  };

  const start = () => host ??= OpenCodeWorkerd.create({
    storage,
    log: { emit: () => undefined },
    config: { providers: { anthropic: { settings: { apiKey: "internal" } } } },
    plugins: [Plugin.define({
      id: "application-only",
      async setup(ctx) {
        await ctx.session.hook("http.request", async (event) => {
          event.response = event.kind === "generate" ? await route(event.request) : new Response(null, { status: 403 });
        });
        await ctx.session.hook("retry", (event) => { event.decision = { retry: false }; });
        await ctx.tool.transform((tools) => {
          for (const tool of tools.list()) tools.remove(tool.id);
        });
      },
    })],
    fetch: async () => new Response(null, { status: 403 }),
  });

  const migrate = (snapshot: Snapshot, sequence?: number) => state.blockConcurrencyWhile(async () => {
    const floor = await storage.get<number>("generation") ?? 0;

    if (snapshot.generation < floor) throw new Error("Expired history");

    if (sequence !== undefined) {
      if (sequence <= (await storage.get<number>("sequence") ?? 0)) throw new Error("Duplicate dispatch");
      await storage.put("sequence", sequence);
    }

    const sdk = await start();
    const id = `ses_puterminator${snapshot.first}`;

    if (await storage.get("thread") === id) return id;
    const time = { created: Date.now(), updated: Date.now() };

    const messages = snapshot.rows.map((row, index) => {
      const message = decodeMessage(row);

      const text = Predicate.isString(message.content) ? message.content :
        message.content.flatMap((block) => block.type === "text" && Predicate.isString(block.text) ? [block.text] : []).join("\n");

      const common = { id: `msg_puterminator${snapshot.first}_${index}`, time: { created: time.created } };

      if (message.role === "user") return { ...common, type: "user", text };

      return { ...common, type: "assistant", agent: "build", model, content: [{ type: "text", text }], finish: "stop", time: { ...common.time, completed: time.created } };
    });

    try {
      await sdk.experimental.session.import({
        info: { id, title: "puterminator", location, projectID: "global", permissions, time, model, cost: 0, tokens },
        messages, location,
      });
    } catch (cause) {
      await sdk.sessions.get({ sessionID: id }).catch(() => { throw cause; });
    }

    await storage.put("thread", id);

    return id;
  });

  const active = new Map<string, AbortController>();

  const send = async (key: string, body: string, snapshot: Snapshot, sequence: number) => {
    const sessionID = await migrate(snapshot, sequence);
    const sdk = await start();
    const abort = new AbortController();
    active.set(key, abort);

    return new Promise<Response>((resolve, reject) => {
      requests.set(key, { abort, body, reply: resolve });

      const run = async () => {
        try {
          await sdk.sessions.generate({ sessionID, prompt: key }, { signal: abort.signal });
          reject(new Error("No authorized provider dispatch"));
        } catch (cause) {
          reject(cause);
        } finally {
          requests.delete(key);
          active.delete(key);
        }
      };

      state.waitUntil(run());
    });
  };

  const erase = (generation: number) => state.blockConcurrencyWhile(async () => {
    if ((await storage.get<number>("generation") ?? 0) >= generation) return;

    for (const controller of active.values()) controller.abort();
    requests.clear();

    if (host) await (await host).close();
    host = undefined;
    await Promise.all([storage.deleteAll(), storage.put("generation", generation)]);
  });

  const receipt = async (key: string) => {
    const last = await storage.get<{ key: string; generation: string }>("receipt");

    return last?.key === key ? last.generation : null;
  };

  return { migrate, erase, send, receipt, cancel: (key: string) => active.get(key)?.abort() };
};
