import { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import { Plugin } from "@opencode/plugin";
import { DurableObject } from "cloudflare:workers";
import { Effect, Redacted } from "effect";
import { signSession, socketSessions, verifySession } from "../../src/server/http/session.ts";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- composition root for the isolated workerd object
import { makeStore } from "../../src/server/store.ts";
import { tokenCipher } from "../../src/server/token-cipher.ts";
import { inferenceHost, sdkCall } from "../../src/server/inference/sdk.ts";
import { fakeGateway } from "../../src/server/inference/router.ts";
import { OLLAMA_MODEL } from "../../src/server/inference/ollama.ts";

export class Connections extends DurableObject {
  store = makeStore(
    {
      exec: (query, ...args) => this.ctx.storage.sql.exec(query, ...args).toArray(),
      transaction: (body) => this.ctx.storage.transactionSync(body),
    },
    tokenCipher(Redacted.make(new Uint8Array(32)), this.ctx.id.toString()),
  );
  sockets = socketSessions(this.store);
  waiting = Promise.withResolvers();
  resume = Promise.withResolvers();

  async upgrade() {
    this.store.setToken(await Effect.runPromise(this.store.sealToken("fixture")));
    const secret = Redacted.make("synthetic");
    const cookie = await Effect.runPromise(signSession(secret, "fixture", 0));
    const session = await Effect.runPromise(verifySession(secret, cookie));
    const tag = this.sockets.authorize(session);
    const pair = new globalThis.WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [tag]);
    this.waiting.resolve();
    await this.resume.promise;

    return {
      greeting: this.sockets.authorize(session),
      broadcasts: this.ctx.getWebSockets(this.sockets.tag()).length,
      frame: this.sockets.accepts(this.ctx.getTags(pair[1])),
    };
  }

  async revoke(deleting) {
    await this.waiting.promise;
    const replacement = await Effect.runPromise(this.store.sealToken("replacement"));

    if (deleting) this.store.deleteUserData("2026-12", 1);
    else {
      this.store.deleteToken();
      this.store.setSecret("session_gen", "1");
    }

    this.store.setToken(replacement);
    this.resume.resolve();
  }

  webSocketClose(socket) {
    socket.close(1000, "done");
  }
}

export class Runtime extends DurableObject {
  sdk = inferenceHost(this.ctx, {
    kind: "fake",
    messages: fakeGateway("https://fixture.invalid").messages,
  });

  async expired() {
    const result = await Effect.runPromise(
      Effect.flip(
        sdkCall("migrate", () => this.sdk.migrate({ first: 1, generation: 0, rows: [] })),
      ),
    );

    return {
      tag: result._tag,
      operation: result.operation,
      expired: result.cause instanceof Error && result.cause.message === "Expired history",
    };
  }

  async fetch(request) {
    const [, , user, action] = new URL(request.url).pathname.split("/");

    const snapshot = {
      first: 1,
      generation: 0,
      rows: [
        JSON.stringify({ role: "user", content: user }),
        JSON.stringify({ role: "assistant", content: "done" }),
      ],
    };

    if (action === "subtitle") {
      const runtime = inferenceHost(this.ctx, { kind: "ollama", key: Redacted.make("fixture") });
      const key = `grant-${crypto.randomUUID()}`;

      const body = JSON.stringify({
        model: OLLAMA_MODEL,
        system: "Translate into German.",
        messages: [{ role: "user", content: "Hello!" }],
        output_config: {
          format: { type: "json_schema", schema: { type: "object", required: ["sentences"] } },
        },
      });

      const response = await runtime.send(key, body, snapshot, 1);

      if (!(await response.text()).includes("message_stop"))
        throw new Error("Translation stream incomplete");

      return Response.json({ key, id: response.headers.get("x-generation-id") });
    }

    if (action === "charge") {
      const { key } = await this.ctx.storage.get("receipt");

      return Response.json({ key, units: await this.sdk.ollamaUsage(key) });
    }

    if (action === "send")
      return this.sdk.send(`grant-${crypto.randomUUID()}`, JSON.stringify({ user }), snapshot, 1);

    if (action === "again")
      return this.sdk.send(
        `grant-${crypto.randomUUID()}`,
        JSON.stringify({ user }),
        { ...snapshot, generation: 1 },
        2,
      );

    if (action === "recover") return new Response(await this.sdk.receipt("never-arrived", 1));

    if (action === "receipt") {
      const { key } = await this.ctx.storage.get("receipt");

      return new Response(await this.sdk.receipt(key, 1));
    }

    if (action === "cleanup") {
      const { key } = await this.ctx.storage.get("receipt");
      await this.sdk.forgetReceipt("another-grant");
      const retained = await this.sdk.receipt(key);
      await this.sdk.forgetReceipt(key);

      return Response.json([retained, await this.sdk.receipt(key)]);
    }

    if (action === "retention") {
      const sql = this.ctx.storage.sql;

      const tables = sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*'",
        )
        .toArray();

      const found = (needle) =>
        tables
          .filter(({ name }) =>
            sql
              .exec(`SELECT * FROM "${name}"`)
              .toArray()
              .some((row) =>
                Object.values(row).some((cell) =>
                  (cell instanceof ArrayBuffer
                    ? new TextDecoder().decode(cell)
                    : String(cell)
                  ).includes(needle),
                ),
              ),
          )
          .map(({ name }) => name);

      return Response.json({
        translated: found("synthetic-translation"),
        imported: found("puterminator1_0"),
      });
    }

    if (action === "erase") await this.sdk.erase(1, true);

    if (action === "settled") {
      await this.sdk.erase(2, false);

      return Response.json((await this.ctx.storage.get("receipt")) ?? null);
    }

    if (action === "forget") await this.ctx.storage.delete("thread");

    if (action !== "erase") await this.sdk.migrate(snapshot);
    const sql = this.ctx.storage.sql;

    return Response.json(
      sql.exec("SELECT name FROM sqlite_master WHERE name='session_message'").toArray().length
        ? sql.exec("SELECT id FROM session_message ORDER BY seq").toArray()
        : [],
    );
  }
}

export default {
  async fetch(request, env) {
    const [, user] = new URL(request.url).pathname.split("/");

    if (user === "logout" || user === "delete") {
      const connections = env.CONNECTIONS.getByName(user);

      const [result] = await Promise.all([
        connections.upgrade(),
        connections.revoke(user === "delete"),
      ]);

      return Response.json(result);
    }

    if (user === "runtime") {
      const runtime = env.RUNTIME.getByName(new URL(request.url).pathname.split("/")[2]);

      if (new URL(request.url).pathname.endsWith("/expired"))
        return Response.json(await runtime.expired());

      return runtime.fetch(request);
    }

    if (user === "control") return fetch("https://blocked.invalid/");

    if (user === "existing") return env.CHAT.getByName(user).inspect();

    return env.APP.getByName(user).fetch(request);
  },
};

export class App extends DurableObject {
  constructor(state, env) {
    super(state, env);
    this.sql = state.storage.sql;
    this.user = state.id.name;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS fixture_usage (id INTEGER PRIMARY KEY, observed REAL, charged REAL)",
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS checks (reason TEXT)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY, attempts INTEGER, writes INTEGER)",
    );
    this.sql.exec("INSERT OR IGNORE INTO approvals VALUES (1, 0, 0)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS library (id INTEGER PRIMARY KEY, name TEXT)");
    this.sql.exec("INSERT OR IGNORE INTO library VALUES (1, 'first'), (2, 'second')");
  }

  countFiles() {
    return `${this.user}:fixture-count=${this.sql.exec("SELECT count(*) AS n FROM library").one().n}`;
  }

  reserve() {
    const { pending, spent } = this.sql
      .exec(
        "SELECT count(*) - count(charged) AS pending, total(charged) AS spent FROM fixture_usage",
      )
      .one();

    const reason = pending
      ? "unresolved"
      : this.user === "c" && spent >= 0.001
        ? "account cap"
        : "allow";

    this.sql.exec("INSERT INTO checks VALUES (?)", reason);

    if (reason !== "allow") return { reason };
    const { id } = this.sql.exec("INSERT INTO fixture_usage DEFAULT VALUES RETURNING id").one();

    return { reason, id };
  }

  record(id, cost, done) {
    if (Number.isFinite(cost) && cost >= 0) {
      this.sql.exec(
        "UPDATE fixture_usage SET observed = ? WHERE id = ? AND charged IS NULL",
        cost,
        id,
      );
    }

    if (done)
      this.sql.exec(
        "UPDATE fixture_usage SET charged = observed WHERE id = ? AND charged IS NULL",
        id,
      );
  }

  async fetch(request) {
    const [, user, action] = new URL(request.url).pathname.split("/");

    if (user !== this.user) return new Response(null, { status: 403 });
    const chat = this.env.CHAT.getByName(this.user);
    const before = this.sql.exec("SELECT count(*) AS n FROM checks").one().n;

    if (action === "apply" && request.method === "POST") {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE approvals SET attempts = attempts + 1 WHERE id = 1");
        this.sql.exec("UPDATE approvals SET writes = writes + 1 WHERE id = 1 AND writes = 0");

        if (this.sql.exec("SELECT changes() AS n").one().n) {
          this.sql.exec("UPDATE library SET name = 'approved' WHERE id = 1");
        }
      });
    } else if (action === "reconcile") {
      this.sql.exec("UPDATE fixture_usage SET charged = ? WHERE id = 3 AND charged IS NULL", 0.004);
    }

    const inspect = ["inspect", "apply", "reconcile"].includes(action);

    if (!inspect) this.sql.exec("INSERT INTO messages (json) VALUES (?)", `${user}:${action}`);
    const result = inspect ? await chat.inspect() : await chat.turn(action);

    return Response.json({
      ...result,
      checks: this.sql
        .exec("SELECT reason FROM checks WHERE rowid > ? ORDER BY rowid", before)
        .toArray()
        .map((row) => row.reason),
      ledger: this.sql.exec("SELECT * FROM fixture_usage ORDER BY id").toArray(),
      ...this.sql.exec("SELECT attempts, writes FROM approvals").one(),
      file: this.sql.exec("SELECT name FROM library WHERE id = 1").one().name,
      messages: this.sql
        .exec("SELECT json FROM messages ORDER BY seq")
        .toArray()
        .map((row) => row.json),
    });
  }
}

export class Chat extends DurableObject {
  boot = crypto.randomUUID();
  calls = [];
  action = "boot";

  constructor(state, env) {
    super(state, env);
    this.user = state.id.name;
    this.app = () => env.APP.getByName(this.user);
    this.storage = state.storage;

    if (state.id.name === "existing") {
      state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL)",
      );
    }

    this.host = state.blockConcurrencyWhile(() => this.#createHost());
  }

  #createHost() {
    const countFiles = () => this.app().countFiles();

    return OpenCodeWorkerd.create({
      storage: this.storage,
      plugins: [
        Plugin.define({
          id: "fixture",
          async setup(ctx) {
            await ctx.tool.transform((tools) => {
              for (const tool of tools.list()) tools.remove(tool.id);
              tools.add({
                name: "count_files",
                options: { codemode: false },
                description: "Count files",
                input: { type: "object", properties: {}, additionalProperties: false },
                async execute() {
                  return { content: await countFiles() };
                },
              });
            });
          },
        }),
      ],
      config: { providers: { openrouter: { options: { apiKey: "fixture" } } } },
      fetch: (input, init) => this.#preflight(new Request(input, init)),
    });
  }

  async #preflight(request) {
    if (
      request.method !== "POST" ||
      request.url !== "https://openrouter.ai/api/v1/chat/completions"
    ) {
      this.calls.push("unexpected");

      return new Response(null, { status: 403 });
    }

    const body = await request.json();
    const { reason, id } = await this.app().reserve();

    if (reason !== "allow") return Response.json({ error: { message: reason } }, { status: 403 });
    const response = this.#provider(body, id, request.signal);
    const record = (cost, done) => this.app().record(id, cost, done);
    const decoder = new TextDecoder();
    let buffer = "";

    const meter = new TransformStream({
      async transform(bytes, controller) {
        buffer += decoder.decode(bytes, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop();

        for (const frame of frames) {
          const data = frame.slice("data: ".length);

          if (data === "[DONE]") {
            await record(null, true);
          } else {
            const usage = JSON.parse(data).usage;
            const cost = usage?.is_byok ? usage.cost_details?.upstream_inference_cost : usage?.cost;

            if (Number.isFinite(cost) && cost >= 0) {
              await record(cost, false);
            }
          }
        }

        controller.enqueue(bytes);
      },
    });

    return new Response(response.pipeThrough(meter), {
      headers: { "Content-Type": "text/event-stream" },
    });
  }

  #provider(body, id, signal) {
    this.calls.push({
      model: body.model,
      stream: body.stream,
      tools: body.tools.map((tool) => tool.function.name),
      last: body.messages.at(-1).content,
      prior: body.messages
        .filter((message) => message.role === "user")
        .map((message) => message.content),
      sawReply: body.messages.some(
        (message) => message.role === "assistant" && message.content === "Two files.",
      ),
    });
    const first = id === 1;
    const stop = this.action.startsWith("stop") || this.action === "crash";

    const delta = first
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_fixture",
              type: "function",
              function: { name: "count_files", arguments: "{}" },
            },
          ],
        }
      : { role: "assistant", content: stop ? "Partial" : "Two files." };

    const chunk = {
      id: `gen-fixture-${id}`,
      object: "chat.completion.chunk",
      model: body.model,
      created: 1,
      choices: [{ index: 0, delta, finish_reason: stop ? null : first ? "tool_calls" : "stop" }],
      usage:
        this.action === "stop-missing"
          ? undefined
          : {
              prompt_tokens: 12,
              completion_tokens: 3,
              total_tokens: 15,
              ...(this.action === "standard"
                ? { cost: 0.001 }
                : {
                    cost: 0,
                    is_byok: true,
                    cost_details: { upstream_inference_cost: stop ? 0.003 : 0.001 },
                  }),
            },
    };

    const pending = this.pending;
    let sent = false;

    return new ReadableStream(
      {
        start(controller) {
          if (stop)
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
        pull(controller) {
          if (sent) {
            pending.resolve(signal);

            return;
          }

          sent = true;
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));

          if (!stop) {
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
  }

  async turn(action) {
    this.action = action;
    this.calls = [];
    this.pending = Promise.withResolvers();
    const host = await this.host;
    let sessionID = await this.storage.get("fixture-session");

    if (!sessionID) {
      const session = await host.sessions.create({
        title: "Fixture",
        location: { directory: "/" },
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "count_files", resource: "*", effect: "allow" },
        ],
        model: { providerID: "openrouter", id: "openai/gpt-4o-mini" },
      });

      sessionID = session.id;
      await this.storage.put("fixture-session", sessionID);
    }

    await host.sessions.prompt({ sessionID, text: `${this.user}:${action}` });

    if (action === "crash") {
      const signal = await this.pending.promise;
      await this.storage.sync();

      return { boot: this.boot, sessionID, calls: this.calls, aborted: signal.aborted };
    }

    if (action.startsWith("stop")) {
      const signal = await this.pending.promise;
      await host.sessions.interrupt({ sessionID });

      return { ...(await this.inspect()), aborted: signal.aborted };
    }

    return this.inspect();
  }

  async inspect() {
    const host = await this.host;
    const sessionID = await this.storage.get("fixture-session");

    const list = async () => {
      await host.sessions.wait({ sessionID });

      return (await host.message.list({ sessionID })).data;
    };

    const deadline = Date.now() + 10_000;
    let data = await list();

    while (data[0]?.type !== "idle") {
      if (Date.now() > deadline) throw new Error("Turn never settled");
      await scheduler.wait(20);
      data = await list();
    }

    const steps = data.filter((message) => message.type === "assistant").reverse();
    const { cost, tokens, outcome } = await host.sessions.get({ sessionID });
    const calls = this.calls.splice(0);

    return {
      boot: this.boot,
      sessionID,
      calls,
      users: data.filter((message) => message.type === "user").map((message) => message.text),
      steps: steps.map((step) => [step.finish, step.cost]),
      reply: steps.at(-1)?.content[0]?.text,
      cost,
      tokens,
      outcome,
    };
  }
}
