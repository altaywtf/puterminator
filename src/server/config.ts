import { Config, Effect, Option, Record, Redacted, Schema } from "effect";
import { DevUpstream } from "./dev";
import { OLLAMA_MODEL } from "./ollama";
import type { OpenSubtitlesCredentials } from "./opensubtitles";

const Secret = Schema.String.check(
  Schema.makeFilter((s: string) => {
    const t = s.trim();

    return (t.length > 0 && t !== "undefined" && t !== "null") || "must be set";
  }),
);

const AuthFields = {
  PUTIO_CLIENT_ID: Secret,
  PUTIO_CLIENT_SECRET: Secret,
  SESSION_SECRET: Secret.check(Schema.isMinLength(32)),
} as const;

type AuthConfig = {
  readonly putioClientId: string;
  readonly putioClientSecret: Redacted.Redacted<string>;
  readonly sessionSecret: Redacted.Redacted<string>;
};

export type AppConfig = {
  /** null when a sign-in secret is invalid: every route but /api/me fails closed. */
  readonly auth: AuthConfig | null;
  readonly routerKey: Redacted.Redacted<string> | null;
  readonly paused: boolean;
  readonly model: string;
  /** Each user's monthly credits. */
  readonly monthlyCredits: number;
  /** Everyone's monthly credits together; the pace line spreads them over the month. */
  readonly poolBudgetCredits: number;
  /** `YYYY-MM:credits` from OpenRouter plus direct spend during cutover. */
  readonly consoleSpend: string;
  /** put.io usernames whose credits never run out. */
  readonly unlimitedUsers: ReadonlyArray<string>;
  /** null when any of the three OpenSubtitles keys is unset: translations then use put.io's subtitles only. */
  readonly openSubtitles: OpenSubtitlesCredentials | null;
  /** TMDB read access token; null translates without film and show facts. */
  readonly tmdbToken: Redacted.Redacted<string> | null;
  /** Local dev only: base URL of the fake put.io and Anthropic. */
  readonly devUpstream: string | null;
};

const invalidAuthKeys = (raw: { readonly [K in keyof typeof AuthFields]: string }) =>
  Record.keys(AuthFields).filter((k) => !Schema.is(AuthFields[k])(raw[k]));

const validateAuth = (raw: { readonly [K in keyof typeof AuthFields]: string }) =>
  Effect.gen(function* () {
    const bad = invalidAuthKeys(raw);

    if (bad.length > 0) {
      yield* Effect.logWarning(`sign-in is not configured: ${bad.join(", ")}`);

      return null;
    }

    const auth: AuthConfig = {
      putioClientId: raw.PUTIO_CLIENT_ID.trim(),
      putioClientSecret: Redacted.make(raw.PUTIO_CLIENT_SECRET.trim()),
      sessionSecret: Redacted.make(raw.SESSION_SECRET),
    };

    return auth;
  });

export const readRouter = Effect.gen(function* () {
  const devUpstream = Option.getOrNull(yield* Config.schema(DevUpstream, "DEV_FAKE_UPSTREAM").pipe(Config.option));
  const byok = yield* Config.Boolean("OPENROUTER_BYOK_ONLY").pipe(Config.withDefault(false));
  const key = yield* Config.option(Config.Redacted("OPENROUTER_API_KEY"));

  if (!devUpstream && !byok) return yield* Effect.die(new Error("Set OPENROUTER_BYOK_ONLY=true for hosted inference"));
  const routerKey = devUpstream ? null : Option.getOrThrowWith(Option.filter(key, (k) => Schema.is(Secret)(Redacted.value(k))), () => new Error("Set OPENROUTER_API_KEY for hosted inference"));

  const model = yield* Config.schema(Schema.Literals(["claude-sonnet-5-5", "claude-haiku-5-5", OLLAMA_MODEL]), "MODEL").pipe(Config.withDefault("claude-sonnet-5-5"));
  const ollamaKey = model === OLLAMA_MODEL ? yield* Config.Redacted("OLLAMA_API_KEY") : null;

  if (ollamaKey && !Schema.is(Secret)(Redacted.value(ollamaKey))) return yield* Effect.die(new Error("Set OLLAMA_API_KEY"));

  return { devUpstream, routerKey, model, ollamaKey };
});

/**
 * Read in the Worker's construction phase: each key becomes a secret binding on deploy. A missing
 * key fails Init, so a deploy without it stops instead of deleting the live secret; a present but
 * invalid one leaves `auth` null.
 */
export const readConfig = Effect.gen(function* () {
  const PUTIO_CLIENT_ID = yield* Config.String("PUTIO_CLIENT_ID");
  const PUTIO_CLIENT_SECRET = yield* Config.Redacted("PUTIO_CLIENT_SECRET");
  const SESSION_SECRET = yield* Config.Redacted("SESSION_SECRET");
  const { routerKey, devUpstream, model } = yield* readRouter;
  const paused = yield* Config.Boolean("INFERENCE_PAUSED").pipe(Config.withDefault(false));
  const monthlyCredits = yield* Config.Int("MONTHLY_CREDITS").pipe(Config.withDefault(300));
  const poolBudgetCredits = yield* Config.Int("POOL_BUDGET_CREDITS").pipe(Config.withDefault(19_000));
  const consoleSpend = yield* Config.String("CONSOLE_SPEND").pipe(Config.withDefault(""));
  const unlimitedUsers = (yield* Config.String("UNLIMITED_USERS").pipe(Config.withDefault(""))).split(",").map((u) => u.trim()).filter((u) => u.length > 0);
  const openSubtitlesKey = yield* Config.option(Config.Redacted("OPENSUBTITLES_API_KEY"));
  const openSubtitlesUser = yield* Config.option(Config.String("OPENSUBTITLES_USERNAME"));
  const openSubtitlesPassword = yield* Config.option(Config.Redacted("OPENSUBTITLES_PASSWORD"));

  const openSubtitles = Option.getOrNull(
    Option.all({ apiKey: openSubtitlesKey, username: openSubtitlesUser, password: openSubtitlesPassword }).pipe(Option.filter(({ username }) => username.trim() !== "")),
  );

  const tmdbToken = Option.getOrNull(yield* Config.option(Config.Redacted("TMDB_READ_TOKEN")));

  const auth = yield* validateAuth({
    PUTIO_CLIENT_ID,
    PUTIO_CLIENT_SECRET: Redacted.value(PUTIO_CLIENT_SECRET),
    SESSION_SECRET: Redacted.value(SESSION_SECRET),
  });

  const config: AppConfig = { auth, routerKey, paused, model, monthlyCredits, poolBudgetCredits, consoleSpend, unlimitedUsers, openSubtitles, tmdbToken, devUpstream };

  return config;
});
