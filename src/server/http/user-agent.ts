import type { Effect } from "effect";
import type { HttpServerError } from "effect/http/HttpServerError";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import type { HttpServerResponse } from "effect/http";
import type { DownloadLinksResponse } from "../../shared/tools";

export type FeedbackSender = { readonly username: string; readonly email: string | null };

/** The Worker's view of one user's Durable Object. */
export interface UserAgent {
  /** Stores the token and answers the session generation to sign. */
  readonly setAuth: (
    token: string,
    username: string,
    avatarUrl: string | null,
  ) => Effect.Effect<number>;
  /** Drops the token and ends every session signed so far. */
  readonly signOut: () => Effect.Effect<void>;
  readonly deleteData: () => Effect.Effect<boolean>;
  readonly sessionGen: () => Effect.Effect<number>;
  readonly thumbnail: (id: number) => Effect.Effect<string | null>;
  readonly stream: (id: number) => Effect.Effect<string | null>;
  readonly downloadLinks: (id: number) => Effect.Effect<DownloadLinksResponse | null>;
  readonly takeFeedbackSlot: () => Effect.Effect<FeedbackSender | null>;
  readonly returnFeedbackSlot: () => Effect.Effect<void>;
  readonly fetch: (
    request: HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError>;
}
