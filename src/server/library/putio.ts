import {
  buildFileHlsStreamUrl,
  buildPutioUrl,
  createPutioSdkEffectClient,
  isPutioAuthError,
  isPutioRateLimitError,
  makePutioFetchLayer,
  putioSdkLayer,
  requestJson,
  requestText,
} from "@putdotio/sdk";
import type { PutioSdkContext, PutioSdkError } from "@putdotio/sdk";
import { Clock, Duration, Effect, Layer, Match, Predicate, Schema } from "effect";
import type { DownloadLinksResponse } from "../../shared/tools";
import { PUTIO_API, UPLOAD_API } from "../dev";
import type { PutioFile } from "./tree";

const sdk = createPutioSdkEffectClient();

/** put.io rejected the token (401/403). */
export class PutioUnauthorized extends Schema.TaggedError<
  PutioUnauthorized,
  { readonly brand: unique symbol }
>()("PutioUnauthorized", {
  status: Schema.Finite,
}) {}

/** put.io's request window is spent and refills later than a turn should wait. */
export class PutioRateLimited extends Schema.TaggedError<
  PutioRateLimited,
  { readonly brand: unique symbol }
>()("PutioRateLimited", {
  retryAfterMs: Schema.Finite,
}) {}

/** Any other put.io failure: transport, status or decoding. */
export class PutioFailed extends Schema.TaggedError<
  PutioFailed,
  { readonly brand: unique symbol }
>()("PutioFailed", {
  message: Schema.String,
  refused: Schema.optionalKey(Schema.Boolean),
}) {}

export type PutioError = PutioUnauthorized | PutioRateLimited | PutioFailed;

/** Workers need `fetch` called unbound, so pass a closure; tests pass a fake. */
export const putioLayer = (
  accessToken: string | undefined,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
) =>
  putioSdkLayer(accessToken === undefined ? {} : { accessToken }).pipe(
    Layer.provideMerge(makePutioFetchLayer(fetchImpl)),
  );

const minutesLeft = (e: PutioRateLimited) => {
  const minutes = Math.max(1, Math.ceil(e.retryAfterMs / 60_000));

  return `about ${minutes} minute${minutes === 1 ? "" : "s"}`;
};

export const rateLimitMessage = (e: PutioRateLimited) =>
  `put.io rate limit: try again in ${minutesLeft(e)}.`;

const MAX_WAIT_MS = 10_000;
const MAX_ATTEMPTS = 4;

const failedMessage = (label: string, err: PutioSdkError) =>
  `put.io ${label}${"status" in err ? ` → ${err.status}` : ""}`;

const resetWaitMs = (reset: string | undefined, now: number) => {
  const resetAtSec = Number(reset);

  return Number.isFinite(resetAtSec) && resetAtSec > 0 ? resetAtSec * 1000 - now : null;
};

const read = <A, R>(
  label: string,
  effect: Effect.Effect<A, PutioSdkError, R>,
): Effect.Effect<A, PutioError, R> => {
  const loop = (attempt: number): Effect.Effect<A, PutioError, R> =>
    effect.pipe(
      Effect.catch((error) => {
        if (isPutioAuthError(error))
          return Effect.fail(new PutioUnauthorized({ status: error.status }));

        if (!isPutioRateLimitError(error))
          return Effect.fail(new PutioFailed({ message: failedMessage(label, error) }));

        return Effect.gen(function* () {
          const waitMs =
            resetWaitMs(error.reset, yield* Clock.currentTimeMillis) ?? 1000 * 2 ** attempt;

          if (attempt >= MAX_ATTEMPTS || waitMs > MAX_WAIT_MS) {
            return yield* new PutioRateLimited({ retryAfterMs: Math.max(waitMs, 0) });
          }

          yield* Effect.sleep(Duration.millis(Math.max(waitMs, 500)));

          return yield* loop(attempt + 1);
        });
      }),
    );

  return loop(0);
};

/** put.io's own authorize endpoint, as v1 used it; it hands over to the put.io login page. */
export const authorizeUrl = (
  clientId: string,
  redirectUri: string,
  state: string,
  base: string = PUTIO_API,
) =>
  buildPutioUrl(base, "/v2/oauth2/authenticate", {
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    state,
  });

/** Any failure, including `invalid_grant` for a reused code, means sign-in failed. */
export const exchangeCode = (input: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
}) =>
  sdk.auth
    .exchangeAuthorizationCode(input)
    .pipe(Effect.mapError(() => new PutioFailed({ message: "put.io code exchange failed" })));

const AccountInfo = Schema.Struct({
  info: Schema.Struct({
    user_id: Schema.Finite,
    username: Schema.String,
    avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
    mail: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});

const MAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

const replyAddress = (raw: string | null | undefined): string | null =>
  raw && raw.length <= 254 && MAIL.test(raw) ? raw : null;

const httpsUrl = (raw: string | null | undefined): string | null => {
  if (!raw) return null;

  try {
    return new URL(raw).protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
};

export const accountInfo = read(
  "/account/info",
  requestJson(AccountInfo, { method: "GET", path: "/v2/account/info" }),
).pipe(
  Effect.map(({ info }) => ({
    userId: info.user_id,
    username: info.username,
    avatarUrl: httpsUrl(info.avatar_url),
    email: replyAddress(info.mail),
  })),
);

const Disk = Schema.Struct({
  info: Schema.Struct({ disk: Schema.Struct({ avail: Schema.Finite, size: Schema.Finite }) }),
});

export const diskUsage = read(
  "/account/info",
  requestJson(Disk, { method: "GET", path: "/v2/account/info" }),
).pipe(Effect.map(({ info }) => info.disk));

const ScanFile = Schema.Struct({
  id: Schema.Finite,
  parent_id: Schema.NullOr(Schema.Finite),
  name: Schema.String,
  size: Schema.Finite,
  file_type: Schema.String,
  content_type: Schema.NullOr(Schema.String),
  extension: Schema.NullOr(Schema.String),
  crc32: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  first_accessed_at: Schema.NullOr(Schema.String),
});

const ListPage = Schema.Struct({
  files: Schema.Array(ScanFile),
  cursor: Schema.NullOr(Schema.String),
});

const listPaged = (
  parentId: number,
  perPage: number,
): Effect.Effect<Array<PutioFile>, PutioError, PutioSdkContext> =>
  Effect.gen(function* () {
    const first = yield* read(
      "/files/list",
      requestJson(ListPage, {
        method: "GET",
        path: "/v2/files/list",
        query: { parent_id: parentId, per_page: perPage, hidden: 1 },
      }),
    );

    const files: Array<PutioFile> = [...first.files];
    let cursor = first.cursor;

    while (cursor) {
      const page = yield* read(
        "/files/list/continue",
        requestJson(ListPage, {
          method: "POST",
          path: "/v2/files/list/continue",
          body: { type: "form", value: { cursor, per_page: perPage } },
        }),
      );

      files.push(...page.files);
      cursor = page.cursor;
    }

    return files;
  });

/**
 * Every file the user has, flat: put.io's `parent_id=-1`. The SDK's `files.list` refuses -1, so
 * this goes through its transport directly. A per-folder walk exhausts the request window.
 */
export const listAll = listPaged(-1, 2000);

const FileMedia = Schema.Struct({
  file: Schema.Struct({ file_type: Schema.String, screenshot: Schema.NullOr(Schema.String) }),
});

/** A file's type and screenshot URL; put.io serves screenshots without auth. */
export const fileMedia = (id: number) =>
  read("/files/:id", requestJson(FileMedia, { method: "GET", path: `/v2/files/${id}` })).pipe(
    Effect.map(({ file }) => file),
  );

const MediaInfo = Schema.Struct({
  file: Schema.Struct({
    content_type: Schema.NullOr(Schema.String),
    media_info: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          mime_type: Schema.optional(Schema.NullOr(Schema.String)),
          format: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                name: Schema.optional(Schema.String),
                duration: Schema.optional(Schema.Finite),
                bit_rate: Schema.optional(Schema.Finite),
              }),
            ),
          ),
          streams: Schema.optional(
            Schema.Array(
              Schema.Struct({
                codec_type: Schema.optional(Schema.String),
                codec_name: Schema.optional(Schema.NullOr(Schema.String)),
                profile: Schema.optional(Schema.NullOr(Schema.String)),
                width: Schema.optional(Schema.Finite),
                height: Schema.optional(Schema.Finite),
                channels: Schema.optional(Schema.Finite),
              }),
            ),
          ),
          playback_issues: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    ),
  }),
});

export const mediaInfo = (id: number) =>
  read(
    "/files/:id",
    requestJson(MediaInfo, { method: "GET", path: `/v2/files/${id}`, query: { media_info: 1 } }),
  ).pipe(Effect.map(({ file }) => file));

const DownloadToken = Schema.Struct({ info: Schema.Struct({ download_token: Schema.String }) });

/**
 * put.io's download token: scoped to download and stream URLs, the same token put.io's own web
 * app puts in its player URLs. The OAuth token itself never leaves the Durable Object.
 */
export const downloadToken = read(
  "/account/info",
  requestJson(DownloadToken, {
    method: "GET",
    path: "/v2/account/info",
    query: { download_token: 1 },
  }),
).pipe(Effect.map(({ info }) => info.download_token));

export const hlsUrl = (id: number, token: string, base: string = PUTIO_API) =>
  buildFileHlsStreamUrl(base, id, { downloadToken: token });

const write = <A, R>(
  label: string,
  effect: Effect.Effect<A, PutioSdkError, R>,
): Effect.Effect<A, PutioError, R> =>
  effect.pipe(
    Effect.catch((error): Effect.Effect<never, PutioError> => {
      if (isPutioAuthError(error))
        return Effect.fail(new PutioUnauthorized({ status: error.status }));

      if (isPutioRateLimitError(error))
        return Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            Effect.fail(
              new PutioRateLimited({
                retryAfterMs: Math.max(resetWaitMs(error.reset, now) ?? 60_000, 0),
              }),
            ),
          ),
        );

      const message = failedMessage(label, error);
      const refused = "status" in error && error.status >= 400 && error.status < 500;

      return Effect.fail(
        refused ? new PutioFailed({ message, refused }) : new PutioFailed({ message }),
      );
    }),
  );

/** How a failed write reads on its step. */
export const stepMessage = (e: PutioError) =>
  Match.valueTags(e, {
    PutioRateLimited: (limited) => `put.io rate limit; retry in ${minutesLeft(limited)}`,
    PutioUnauthorized: () => "put.io signed you out",
    PutioFailed: ({ message }) => message,
  });

/** Whether a failed write may still have changed put.io. */
export const maybeApplied = (e: PutioError) => Predicate.isTagged(e, "PutioFailed") && !e.refused;

const Ok = Schema.Struct({ status: Schema.String });

/** With trash off, put.io's delete is permanent, so trash changes check this first. */
export const trashEnabled = read(
  "/account/settings",
  requestJson(Schema.Struct({ settings: Schema.Struct({ trash_enabled: Schema.Boolean }) }), {
    method: "GET",
    path: "/v2/account/settings",
  }),
).pipe(Effect.map(({ settings }) => settings.trash_enabled));

/** Moves one file to put.io's trash. Never passes skip_trash. */
export const trashFile = (id: number) =>
  write(
    "/files/delete",
    requestJson(Ok, {
      method: "POST",
      path: "/v2/files/delete",
      body: { type: "form", value: { file_ids: String(id) } },
    }),
  );

/** Puts one trashed file back where it was. */
export const restoreFile = (id: number) =>
  write(
    "/trash/restore",
    requestJson(Ok, {
      method: "POST",
      path: "/v2/trash/restore",
      body: { type: "form", value: { file_ids: String(id) } },
    }),
  );

export const renameFile = (id: number, name: string) =>
  write(
    "/files/rename",
    requestJson(Ok, {
      method: "POST",
      path: "/v2/files/rename",
      body: { type: "form", value: { file_id: id, name } },
    }),
  );

const MoveResult = Schema.Struct({ errors: Schema.optional(Schema.Array(Schema.Unknown)) });

/** put.io answers 200 with an `errors` list when a move fails; that is a failure too. */
export const moveFile = (id: number, parentId: number) =>
  write(
    "/files/move",
    requestJson(MoveResult, {
      method: "POST",
      path: "/v2/files/move",
      body: { type: "form", value: { file_ids: String(id), parent_id: parentId } },
    }),
  ).pipe(
    Effect.flatMap((r) =>
      (r.errors ?? []).length > 0
        ? Effect.fail(new PutioFailed({ message: "put.io /files/move → refused", refused: true }))
        : Effect.void,
    ),
  );

const Created = Schema.Struct({ file: Schema.Struct({ id: Schema.Finite }) });

const LinksCreated = Schema.Struct({ id: Schema.Finite });

const LinksInfo = Schema.Struct({
  links_status: Schema.String,
  links: Schema.NullOr(Schema.Struct({ download_links: Schema.Array(Schema.String) })),
  error_msg: Schema.optional(Schema.NullOr(Schema.String)),
});

/** Asks put.io to make direct download links for these files and folders; it answers with a job id. */
export const createDownloadLinks = (ids: ReadonlyArray<number>) =>
  write(
    "/download_links/create",
    requestJson(LinksCreated, {
      method: "POST",
      path: "/v2/download_links/create",
      body: { type: "form", value: { file_ids: ids.join(",") } },
    }),
  ).pipe(Effect.map(({ id }) => id));

/** A download-links job: still working, done with one link per file, or failed. */
export const downloadLinks = (id: number) =>
  read(
    "/download_links",
    requestJson(LinksInfo, { method: "GET", path: `/v2/download_links/${id}` }),
  ).pipe(
    Effect.map((r): DownloadLinksResponse =>
      r.links_status === "DONE" && r.links
        ? { status: "done", links: r.links.download_links }
        : r.links_status === "ERROR"
          ? { status: "error", message: r.error_msg ?? "put.io couldn’t make the links" }
          : { status: "pending" },
    ),
  );

export const createFolder = (name: string, parentId: number) =>
  write(
    "/files/create-folder",
    requestJson(Created, {
      method: "POST",
      path: "/v2/files/create-folder",
      body: { type: "form", value: { name, parent_id: parentId } },
    }),
  ).pipe(Effect.map(({ file }) => file.id));

const Subtitles = Schema.Struct({
  subtitles: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      language_code: Schema.String,
      source: Schema.String,
      name: Schema.String,
    }),
  ),
});

export const listSubtitles = (videoId: number) =>
  read(
    "/files/:id/subtitles",
    requestJson(Subtitles, { method: "GET", path: `/v2/files/${videoId}/subtitles` }),
  ).pipe(Effect.map(({ subtitles }) => subtitles));

export const downloadSubtitle = (videoId: number, key: string) =>
  read(
    "/files/:id/subtitles/:key",
    requestText({
      method: "GET",
      path: `/v2/files/${videoId}/subtitles/${encodeURIComponent(key)}`,
      query: { format: "srt" },
    }),
  );

export const uploadText = (name: string, parentId: number, text: string) =>
  Effect.suspend(() => {
    const form = new FormData();
    form.set("parent_id", String(parentId));
    form.set("filename", name);
    form.set("file", new Blob([text], { type: "application/x-subrip" }), name);

    return write(
      "/files/upload",
      requestJson(Created, {
        method: "POST",
        baseUrl: UPLOAD_API,
        path: "/v2/files/upload",
        body: { type: "form-data", value: form },
      }),
    );
  }).pipe(Effect.map(({ file }) => file.id));
