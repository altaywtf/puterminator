import { Config, Effect, Option, Record, Redacted, Schema } from "effect";
import { DEFAULT_MONTHLY_CREDITS } from "../shared/credits";
import { DevUpstream } from "./dev";
import { OLLAMA_MODEL } from "./inference/ollama";
import type { OpenSubtitlesCredentials } from "./subtitles/opensubtitles";
import { parseTokenKey } from "./token-cipher";
import type { TokenKey } from "./token-cipher";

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
  /** Encrypts put.io tokens at rest. */
  readonly tokenKey: TokenKey;
  readonly paused: boolean;
  readonly model: string;
  /** Each user's monthly credits. */
  readonly monthlyCredits: number;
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
  const devUpstream = Option.getOrNull(
    yield* Config.schema(DevUpstream, "DEV_FAKE_UPSTREAM").pipe(Config.option),
  );

  if (devUpstream !== null) return { devUpstream, ollamaKey: null };
  const ollamaKey = yield* Config.Redacted("OLLAMA_API_KEY");

  if (!Schema.is(Secret)(Redacted.value(ollamaKey)))
    return yield* Effect.die(new Error("Set OLLAMA_API_KEY"));

  return { devUpstream, ollamaKey };
});

/**
 * Read in the Worker's construction phase: each key becomes a secret binding on deploy. A missing
 * key fails Init, so a deploy without it stops instead of deleting the live secret; a present but
 * invalid sign-in secret leaves `auth` null, and an invalid token key fails Init.
 */
export const readConfig = Effect.gen(function* () {
  const PUTIO_CLIENT_ID = yield* Config.String("PUTIO_CLIENT_ID");
  const PUTIO_CLIENT_SECRET = yield* Config.Redacted("PUTIO_CLIENT_SECRET");
  const SESSION_SECRET = yield* Config.Redacted("SESSION_SECRET");
  const tokenKey = parseTokenKey(Redacted.value(yield* Config.Redacted("TOKEN_ENCRYPTION_KEY")));

  if (Option.isNone(tokenKey))
    return yield* Effect.die(new Error("Set TOKEN_ENCRYPTION_KEY to 32 random bytes in base64"));

  const { devUpstream } = yield* readRouter;
  const paused = yield* Config.Boolean("INFERENCE_PAUSED").pipe(Config.withDefault(false));

  const monthlyCredits = yield* Config.Int("MONTHLY_CREDITS").pipe(
    Config.withDefault(DEFAULT_MONTHLY_CREDITS),
  );

  const openSubtitlesKey = yield* Config.option(Config.Redacted("OPENSUBTITLES_API_KEY"));
  const openSubtitlesUser = yield* Config.option(Config.String("OPENSUBTITLES_USERNAME"));
  const openSubtitlesPassword = yield* Config.option(Config.Redacted("OPENSUBTITLES_PASSWORD"));

  const openSubtitles = Option.getOrNull(
    Option.all({
      apiKey: openSubtitlesKey,
      username: openSubtitlesUser,
      password: openSubtitlesPassword,
    }).pipe(Option.filter(({ username }) => username.trim() !== "")),
  );

  const tmdbToken = Option.getOrNull(yield* Config.option(Config.Redacted("TMDB_READ_TOKEN")));

  const auth = yield* validateAuth({
    PUTIO_CLIENT_ID,
    PUTIO_CLIENT_SECRET: Redacted.value(PUTIO_CLIENT_SECRET),
    SESSION_SECRET: Redacted.value(SESSION_SECRET),
  });

  const config: AppConfig = {
    auth,
    tokenKey: tokenKey.value,
    paused,
    model: OLLAMA_MODEL,
    monthlyCredits,
    openSubtitles,
    tmdbToken,
    devUpstream,
  };

  return config;
});
