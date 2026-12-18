import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Cause, Clock, Effect, Option, Predicate, Schema } from "effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import { HttpServerResponse } from "effect/http";
import { CREDIT_TOKENS, ServerFrame } from "../shared/contract";
import type { ServerEvent } from "../shared/contract";
import { readConfig, readRouter } from "./config";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- composition root: the Durable Object wires the agent's dependencies here
import { makeAgent, PoolUnavailable } from "./conversation";
import type { AgentDeps } from "./conversation";
import { upstreamFetch } from "./dev";
import { consoleFloor } from "./credits";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- composition root: the Durable Object builds the OpenSubtitles client from config
import { makeOpenSubtitles } from "./opensubtitles";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- composition root: the Durable Object builds the TMDB client from config
import { makeTmdb } from "./tmdb";
import { modelLayer } from "./runner";
import { inferenceHost, sdkCall } from "./sdk";
import { SESSION_COOKIE, socketSessions, verifySession } from "./session";
import type { Snapshot } from "./sdk";
import { gateway, router } from "./router";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- composition root: the Durable Object owns the SQLite handle it passes in
import { makeStore } from "./store";
import type { PoolHold, Sql } from "./store";

const encodeEvent = Schema.encodeSync(ServerFrame);

export const DO_CLASS_NAME = "Puterminator";
export const POOL_NAME = "pool";
export const RULE_CALLBACK = "rule-due";
export const RECOVERY_CALLBACK = "inference-recovery";
const FEEDBACK_PER_DAY = 5;
const today = () => new Date().toISOString().slice(0, 10);

type PoolLedger = { readonly poolReport: (month: string, user: string, tokens: number, hold?: PoolHold) => Effect.Effect<unknown> };

const decodeLedger = Schema.decodeUnknownSync(Schema.declare<PoolLedger>((stub): stub is PoolLedger =>
  Predicate.isObject(stub) && Predicate.isFunction(stub.poolReport),
));

const decodePoolTotal = (tokens: number) => Schema.decodeUnknownEffect(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(tokens)));

export const reportPool = (stub: ReturnType<Cloudflare.DurableObject["getByName"]>, month: string, user: string, tokens: number, hold?: PoolHold) =>
  Effect.suspend(() => {
    const call = decodeLedger(stub).poolReport(month, user, tokens, hold);

    return Effect.isEffect(call) ? call : Effect.die(new Error("Invalid pool RPC effect"));
  }).pipe(
    Effect.flatMap(decodePoolTotal(tokens)),
    Effect.mapError((cause) => new PoolUnavailable({ cause })),
    Effect.catchDefect((cause) => Effect.fail(new PoolUnavailable({ cause }))),
  );

export const backgroundRunner = Effect.gen(function* () {
  const run = Effect.runPromiseExitWith(yield* Effect.context<never>());

  return <E>(operation: string, effect: Effect.Effect<void, E>) =>
    run(effect.pipe(Effect.tapCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(`background ${operation} failed`, cause))));
});

export class Inference extends Cloudflare.DurableObject<Inference>()(
  "Inference",
  Effect.map(Cloudflare.DurableObjectState, (state) =>
    Effect.gen(function* () {
      const config = yield* readRouter.pipe(Effect.orDie);

      const upstream = gateway(config);

      const runtime = inferenceHost(state.raw, upstream?.messages ?? (() => Promise.reject(new Error("Inference disabled"))), config.ollamaKey);

      return {
        migrate: (snapshot: Snapshot) => sdkCall("migrate", () => runtime.migrate(snapshot)),
        erase: (generation: number, keepReceipt: boolean) => sdkCall("erase", () => runtime.erase(generation, keepReceipt)),
        receipt: (key: string, sequence?: number) => sdkCall("receipt", () => runtime.receipt(key, sequence)),
        ollamaUsage: (key: string) => sdkCall("ollamaUsage", () => runtime.ollamaUsage(key)),
        forgetReceipt: (key: string) => sdkCall("forgetReceipt", () => runtime.forgetReceipt(key)),
        send: (key: string, body: string, snapshot: Snapshot, sequence: number) => sdkCall("send", () => runtime.send(key, body, snapshot, sequence)),
        cancel: (key: string) => sdkCall("cancel", () => runtime.cancel(key)),
      };
    })),
) {}

export default class Puterminator extends Cloudflare.DurableObject<Puterminator>()(
  DO_CLASS_NAME,
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const agents = yield* Cloudflare.DurableObjectScope;
    const inference = yield* Inference;

    return Effect.gen(function* () {
      const config = yield* readConfig.pipe(Effect.orDie);
      const dev = config.devUpstream ? { fetch: upstreamFetch(config.devUpstream), base: config.devUpstream } : null;
      const raw = state.raw;

      const sql: Sql = {
        exec: (query, ...bindings) => raw.storage.sql.exec(query, ...bindings).toArray(),
        transaction: (body) => raw.storage.transactionSync(body),
      };

      const store = makeStore(sql);
      const sockets = socketSessions(store);
      const sdk = inference.getByName(raw.id.toString());
      const runtime = yield* RuntimeContext;
      const runBackground = yield* backgroundRunner;
      let ruleDue: (rule: string, due: number) => Effect.Effect<void> = () => Effect.void;
      const dueRule = yield* Alchemy.makeCallback(RULE_CALLBACK, (job: { readonly rule: string; readonly due: number }) => ruleDue(job.rule, job.due));
      const scheduled = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) => effect.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie, Effect.asVoid);

      const pool = (m: string, tokens: number, hold?: PoolHold) => reportPool(agents.getByName(POOL_NAME), m, raw.id.toString(), tokens, hold);
      const run = Effect.runPromiseWith(yield* Effect.context<never>());

      const upstream = gateway(config);
      const erase = (generation: number) => Effect.suspend(() => sdk.erase(generation, store.secret("inference_pending") !== null)).pipe(Effect.retry({ times: 1 }));

      const recover = Effect.suspend(() => {
        const generation = store.secret("inference_erase");

        return generation === null ? Effect.void : erase(Number(generation)).pipe(Effect.tap(() => Effect.sync(() => store.finishErasure(Number(generation)))));
      });

      let refreshCredits = Effect.void;

      const scheduleRecovery: Effect.Effect<void> = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        for (const minutes of [1, 5, 30]) {
          yield* scheduled(recovery.schedule(String(minutes), { at: now + minutes * 60_000, payload: null }));
        }
      });

      const cleanup = Effect.gen(function* () {
        const key = store.secret("inference_cleanup");

        if (key && !store.secret("inference_pending")) {
          yield* sdk.forgetReceipt(key).pipe(
            Effect.tap(() => Effect.sync(() => store.finishCleanup(key))),
            Effect.catch(() => Effect.logWarning("inference receipt cleanup pending")),
          );
        }
      });

      const transport = upstream && router({
        store,
        scheduleRecovery: () => run(scheduleRecovery),
        budget: config.poolBudgetCredits * CREDIT_TOKENS,
        cap: () => config.unlimitedUsers.includes(store.loadState(Date.now()).username ?? "") ? Number.MAX_SAFE_INTEGER : config.monthlyCredits * CREDIT_TOKENS,
        pool: (m, tokens, hold) => run(pool(m, tokens, hold)),
        background: (task) => raw.waitUntil(task),
        settled: () => run(cleanup.pipe(Effect.andThen(() => store.token() ? refreshCredits : Effect.void))),
        lookup: upstream.lookup,
        ollamaUsage: (key) => run(sdk.ollamaUsage(key)),
        receipt: (key, sequence) => run(sdk.receipt(key, sequence)),
        send: (key, body, snapshot, sequence) => run(sdk.send(key, body, snapshot, sequence).pipe(
          Effect.tapError(() => Effect.logWarning("inference dispatch RPC failed")),
          Effect.tap((response) => response.ok ? Effect.void : Effect.logWarning(`inference HTTP ${response.status}`)),
        )),
        cancel: (key) => run(sdk.cancel(key)),
      });

      const recoverPending: Effect.Effect<void> = Effect.gen(function* () {
        yield* recover.pipe(Effect.catch(() => Effect.logWarning("inference erasure pending")));

        if (transport && store.secret("inference_pending")) {
          yield* transport.recoverIdle.pipe(Effect.catch(() => Effect.logWarning("inference usage unresolved")));
        }

        yield* Effect.logInfo(store.secret("inference_pending") ? "inference hold pending" : "inference hold clear");

        yield* cleanup;
      });

      const recovery = yield* Alchemy.makeCallback(RECOVERY_CALLBACK, () => recoverPending);
      yield* recoverPending;

      const deps: AgentDeps = {
        store,
        model: config.model,
        monthlyCredits: config.monthlyCredits,
        poolBudgetCredits: config.poolBudgetCredits,
        pool,
        unlimitedUsers: config.unlimitedUsers,
        openSubtitles: config.openSubtitles ? makeOpenSubtitles(config.openSubtitles, (input, init) => fetch(input, init)) : null,
        tmdb: config.tmdbToken ? makeTmdb(config.tmdbToken, (input, init) => fetch(input, init)) : null,
        modelClient: modelLayer(transport && !config.paused ? transport.fetch : () => Promise.reject(new Error("Inference disabled"))),
        inference: { erase: (generation) => erase(generation).pipe(Effect.orDie), reconcile: transport?.reconcile ?? Effect.void, scheduleRecovery },
        broadcast: (event: ServerEvent) => {
          const frame = encodeEvent(event);

          for (const ws of raw.getWebSockets(sockets.tag())) {
            try {
              ws.send(frame);
            } catch {}
          }
        },
        disconnect: () => {
          for (const ws of raw.getWebSockets()) {
            try {
              ws.close(4001, "signed out");
            } catch {}
          }
        },
        background: (operation, effect) => raw.waitUntil(runBackground(operation, effect)),
        schedule: {
          set: (rule, at, due, progress) => scheduled(dueRule.schedule(rule, progress === undefined ? { at, payload: { rule, due } } : { at, payload: { rule, due }, progress })),
          cancel: (rule) => scheduled(dueRule.cancel(rule)),
        },
      };

      const agent = yield* makeAgent(dev ? { ...deps, putioFetch: dev.fetch, putioBase: dev.base } : deps);
      refreshCredits = agent.refreshCredits;
      ruleDue = agent.ruleDue;

      return {
        fetch: Effect.gen(function* () {
          yield* recover;

          if (upstream && !config.paused) {
            const thread = store.thread();

            if (thread.first) yield* sdk.migrate(thread).pipe(Effect.catch(() => Effect.logWarning("inference import deferred")));
          }

          const request = yield* HttpServerRequest;
          const session = config.auth ? yield* verifySession(config.auth.sessionSecret, request.cookies[SESSION_COOKIE]) : Option.none();

          const tag = sockets.authorize(session);

          if (!tag) return HttpServerResponse.empty({ status: 401 });
          const [response, socket] = yield* Cloudflare.upgrade({ tags: [tag] });

          if (!sockets.accepts(raw.getTags(socket.ws))) {
            yield* socket.close(4001, "signed out");

            return response;
          }

          for (const event of agent.greeting()) yield* socket.send(encodeEvent(event));

          agent.connected();

          return response;
        }).pipe(Effect.orDie),
        webSocketMessage: Effect.fn(function* (socket: Cloudflare.WebSocket, message: string | ArrayBuffer) {
          if (!sockets.accepts(raw.getTags(socket.ws))) return yield* socket.close(4001, "signed out");

          if (!Predicate.isString(message)) return;
          yield* agent.receive(message);
        }),
        webSocketClose: Effect.fn(function* (socket: Cloudflare.WebSocket, code: number, reason: string) {
          yield* socket.close(code, reason);
        }),
        setAuth: (token: string, username: string, avatarUrl: string | null) => agent.setAuth(token, username, avatarUrl),
        signOut: () => agent.signOut,
        deleteData: () => agent.deleteData,
        sessionGen: () => agent.sessionGen,
        thumbnail: (id: number) => agent.thumbnail(id),
        stream: (id: number) => agent.stream(id),
        downloadLinks: (id: number) => agent.downloadLinks(id),
        takeFeedbackSlot: () =>
          Effect.gen(function* () {
            if (!store.takeFeedbackSlot(today(), FEEDBACK_PER_DAY)) return null;

            return { username: store.loadState(Date.now()).username ?? "unknown", email: yield* agent.contactEmail };
          }),
        returnFeedbackSlot: () => Effect.sync(() => store.returnFeedbackSlot(today())),
        poolReport: (m: string, user: string, tokens: number, hold?: PoolHold) => Effect.sync(() => store.poolReport(m, user, tokens, hold, consoleFloor(config.consoleSpend, m))),
      };
    }).pipe(Effect.provide(Cloudflare.DurableObjectCallbacks));
  }),
) {}
