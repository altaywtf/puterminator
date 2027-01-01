import { Effect, Option, Redacted, Result, Schema } from "effect";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import type { HttpServerError } from "effect/http/HttpServerError";
import { HttpServerResponse } from "effect/http";
import { Feedback, FEEDBACK_MAX_CHARS, feedbackText, WORKER_ROUTES } from "../../shared/contract";
import type { Me } from "../../shared/contract";
import type { AppConfig } from "../config";
import type { FeedbackSender, UserAgent } from "./user-agent";
import { accountInfo, authorizeUrl, exchangeCode, putioLayer } from "../library/putio";
import {
  cookieOptions,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SEC,
  STATE_COOKIE,
  STATE_MAX_AGE_SEC,
  signSession,
  verifySession,
} from "./session";

export class FeedbackFailed extends Schema.TaggedError<
  FeedbackFailed,
  { readonly brand: unique symbol }
>()("FeedbackFailed", {
  cause: Schema.Defect(),
}) {}

export interface RouteDeps<R = never> {
  readonly config: AppConfig;
  readonly agentFor: (uid: string) => UserAgent;
  /** Serves index.html for a path that is neither a static file nor a Worker route. */
  readonly shell: (
    request: HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError, R>;
  readonly putioFetch?: typeof fetch;
  readonly sendFeedback?: (
    feedback: Feedback,
    from: FeedbackSender & { readonly uid: string },
  ) => Effect.Effect<unknown, FeedbackFailed, R>;
}

const decodeFeedback = Schema.decodeUnknownOption(Feedback);
const FEEDBACK_MAX_BODY = FEEDBACK_MAX_CHARS * 4 + 1024;

const text = (body: string, status: number) => HttpServerResponse.text(body, { status });

const expireCookie = (name: string) =>
  HttpServerResponse.expireCookieUnsafe(name, {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "lax",
  });

const isWorkerRoute = (path: string) =>
  WORKER_ROUTES.some((route) =>
    route.endsWith("/*") ? path.startsWith(route.slice(0, -1)) : path === route,
  );

const json = (body: Schema.Json, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

/** Every Worker route, and every path no static file matched. `publicUrl` is the Worker's own URL: the custom domain, or localhost under dev. */
export const makeHandler =
  <R = never>(deps: RouteDeps<R>) =>
  (request: HttpServerRequest, publicUrl: string) =>
    Effect.gen(function* () {
      const origin = URL.canParse(publicUrl) ? new URL(publicUrl).origin : null;
      const url = new URL(request.url, origin ?? "http://localhost");
      const auth = origin ? deps.config.auth : null;
      const path = url.pathname;

      if (path.startsWith("/assets/"))
        return text("not found", 404).pipe(
          HttpServerResponse.setHeader("cache-control", "no-store"),
        );

      if (!isWorkerRoute(path)) return yield* deps.shell(request);

      const current = (raw: string | undefined) =>
        Effect.gen(function* () {
          const session = auth ? yield* verifySession(auth.sessionSecret, raw) : Option.none();

          if (Option.isNone(session)) return session;
          const gen = yield* deps.agentFor(session.value.uid).sessionGen();

          return (session.value.gen ?? 0) === gen ? session : Option.none();
        });

      if (path === "/api/me") {
        const session = yield* current(request.cookies[SESSION_COOKIE]);

        return json({ configured: auth !== null, signedIn: Option.isSome(session) } satisfies Me);
      }

      if (!auth || !origin) {
        if (path.startsWith("/auth/")) return HttpServerResponse.redirect("/");

        return json({ error: "sign-in is not configured" }, 503);
      }

      const callback = `${origin}/auth/callback`;

      if (path === "/auth/login") {
        const state = crypto.randomUUID();

        return HttpServerResponse.redirect(
          authorizeUrl(auth.putioClientId, callback, state, deps.config.devUpstream ?? undefined),
        ).pipe(
          HttpServerResponse.setCookieUnsafe(STATE_COOKIE, state, cookieOptions(STATE_MAX_AGE_SEC)),
        );
      }

      if (path === "/auth/callback") {
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");

        if (!code || !state || state !== request.cookies[STATE_COOKIE])
          return text("Sign-in expired. Try again.", 400);

        const signedIn = yield* Effect.gen(function* () {
          const token = yield* exchangeCode({
            clientId: auth.putioClientId,
            clientSecret: Redacted.value(auth.putioClientSecret),
            redirectUri: callback,
            code,
          });

          const info = yield* accountInfo.pipe(Effect.provide(putioLayer(token, deps.putioFetch)));

          return { token, info };
        }).pipe(Effect.provide(putioLayer(undefined, deps.putioFetch)), Effect.result);

        if (Result.isFailure(signedIn)) {
          yield* Effect.logWarning("sign-in failed", signedIn.failure._tag);

          return text("Sign-in failed. Try again.", 502);
        }

        const uid = `putio-${signedIn.success.info.userId}`;

        const gen = yield* deps
          .agentFor(uid)
          .setAuth(
            signedIn.success.token,
            signedIn.success.info.username,
            signedIn.success.info.avatarUrl,
          );

        const session = yield* signSession(auth.sessionSecret, uid, gen);

        return HttpServerResponse.redirect("/").pipe(
          HttpServerResponse.setCookieUnsafe(
            SESSION_COOKIE,
            session,
            cookieOptions(SESSION_MAX_AGE_SEC),
          ),
          expireCookie(STATE_COOKIE),
        );
      }

      const session = yield* current(request.cookies[SESSION_COOKIE]);

      if (path === "/auth/logout" && request.method === "POST") {
        if (Option.isSome(session)) yield* deps.agentFor(session.value.uid).signOut();

        return json({ ok: true }).pipe(expireCookie(SESSION_COOKIE));
      }

      if (Option.isNone(session)) return json({ error: "unauthorized" }, 401);

      if (path === "/auth/delete" && request.method === "POST") {
        const deleted = yield* deps.agentFor(session.value.uid).deleteData();

        if (!deleted) return json({ error: "busy" }, 409);

        return json({ ok: true }).pipe(expireCookie(SESSION_COOKIE));
      }

      const agent = deps.agentFor(session.value.uid);

      if (path === "/api/feedback" && request.method === "POST") {
        if (request.headers.origin !== origin) return text("bad origin", 403);

        if (Number(request.headers["content-length"] ?? Number.NaN) > FEEDBACK_MAX_BODY)
          return json({ error: "too long" }, 413);
        const body = yield* request.json.pipe(Effect.option);

        const feedback = Option.flatMap(body, decodeFeedback).pipe(
          Option.flatMap((f) =>
            Option.map(Option.fromNullishOr(feedbackText(f.text)), (text) => ({ ...f, text })),
          ),
        );

        if (Option.isNone(feedback)) return json({ error: "bad feedback" }, 400);

        if (!deps.sendFeedback) return json({ error: "feedback is off" }, 503);
        const sender = yield* agent.takeFeedbackSlot();

        if (sender === null) return json({ error: "too many today" }, 429);

        const sent = yield* deps
          .sendFeedback(feedback.value, { ...sender, uid: session.value.uid })
          .pipe(Effect.result);

        if (Result.isFailure(sent)) {
          yield* agent.returnFeedbackSlot();
          yield* Effect.logError("feedback failed", sent.failure);

          return json({ error: "couldn't send" }, 502);
        }

        return json({ ok: true });
      }

      const media = path.match(/^\/api\/files\/(\d{1,15})\/(thumb|stream)$/);

      if (media && request.method === "GET") {
        const id = Number(media[1]);

        if (media[2] === "thumb") {
          const url = yield* agent.thumbnail(id);
          const dev = deps.config.devUpstream;

          return (
            url && (url.startsWith("https://") || (dev !== null && url.startsWith(`${dev}/`)))
              ? HttpServerResponse.redirect(url)
              : HttpServerResponse.empty({ status: 404 })
          ).pipe(HttpServerResponse.setHeader("cache-control", "private, max-age=3600"));
        }

        const hls = yield* agent.stream(id);

        return hls
          ? json({ hls }).pipe(HttpServerResponse.setHeader("cache-control", "no-store"))
          : json({ error: "no stream" }, 404);
      }

      const links = path.match(/^\/api\/download-links\/(\d{1,15})$/);

      if (links && request.method === "GET") {
        const result = yield* agent.downloadLinks(Number(links[1]));

        return (result ? json(result) : json({ error: "no such links" }, 404)).pipe(
          HttpServerResponse.setHeader("cache-control", "no-store"),
        );
      }

      if (path === "/agent" || path.startsWith("/agent/")) {
        if (request.headers.upgrade?.toLowerCase() !== "websocket")
          return text("Expected a WebSocket upgrade.", 426);
        const from = request.headers.origin;

        if (from && from !== origin) return text("bad origin", 403);

        return yield* agent.fetch(request);
      }

      return text("not found", 404);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("request failed", cause).pipe(
          Effect.as(text("Something broke on our side.", 500)),
        ),
      ),
    );
