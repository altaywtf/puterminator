import { Effect, Option, Redacted, Result, Schema } from "effect";

const PREFIX = "enc:";
const VERSION = "v1";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

class TokenCipherError extends Schema.TaggedError<
  TokenCipherError,
  { readonly brand: unique symbol }
>()("TokenCipherError", {
  message: Schema.String,
}) {}

const decodeBase64 = Schema.decodeUnknownResult(Schema.Uint8ArrayFromBase64);
const encodeBase64 = Schema.encodeSync(Schema.Uint8ArrayFromBase64);

const bytesOf = (encoded: string) =>
  Option.map(Result.getSuccess(decodeBase64(encoded)), (bytes) => Uint8Array.from(bytes));

const utf8 = new TextEncoder();

export type TokenKey = Redacted.Redacted<Uint8Array<ArrayBuffer>>;

/** None unless the text is 32 bytes in base64. */
export const parseTokenKey = (encoded: string): Option.Option<TokenKey> =>
  bytesOf(encoded.trim()).pipe(
    Option.filter((bytes) => bytes.length === KEY_BYTES),
    Option.map((bytes) => Redacted.make(bytes)),
  );

export const isSealed = (stored: string) => stored.startsWith(PREFIX);

/** AES-256-GCM envelopes, `enc:v1:<key id>:<nonce>:<ciphertext>`, that open only for the identity they were sealed for. */
export const tokenCipher = (key: TokenKey, identity: string) => {
  const attempt = <A>(message: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: () => new TokenCipherError({ message }) });

  const raw = Redacted.value(key);

  const keyId = attempt("could not identify the token key", () =>
    crypto.subtle.digest("SHA-256", raw),
  ).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest, 0, 4), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      ),
    ),
  );

  const aesKey = attempt("could not load the token key", () =>
    crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]),
  );

  const params = (id: string, iv: Uint8Array<ArrayBuffer>) => ({
    name: "AES-GCM",
    iv,
    additionalData: utf8.encode(JSON.stringify([VERSION, id, identity])),
  });

  return {
    seal: (token: string) =>
      Effect.gen(function* () {
        const id = yield* keyId;
        const aes = yield* aesKey;
        const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));

        const sealed = yield* attempt("could not encrypt the put.io token", () =>
          crypto.subtle.encrypt(params(id, nonce), aes, utf8.encode(token)),
        );

        return `${PREFIX}${VERSION}:${id}:${encodeBase64(nonce)}:${encodeBase64(new Uint8Array(sealed))}`;
      }),
    open: (stored: string) =>
      Effect.gen(function* () {
        const [version, id, nonceText, sealedText, ...rest] = stored
          .slice(PREFIX.length)
          .split(":");

        const nonce = Option.filter(
          bytesOf(nonceText ?? ""),
          (bytes) => bytes.length === NONCE_BYTES,
        );

        const sealed = Option.filter(
          bytesOf(sealedText ?? ""),
          (bytes) => bytes.length >= TAG_BYTES,
        );

        if (
          !isSealed(stored) ||
          version !== VERSION ||
          !id ||
          rest.length > 0 ||
          Option.isNone(nonce) ||
          Option.isNone(sealed)
        ) {
          return yield* new TokenCipherError({
            message: "the stored put.io token has an unknown format",
          });
        }

        if (id !== (yield* keyId))
          return yield* new TokenCipherError({
            message: "the stored put.io token was encrypted with another TOKEN_ENCRYPTION_KEY",
          });
        const aes = yield* aesKey;

        const opened = yield* attempt(
          "the stored put.io token failed authentication: it was altered or belongs to another user",
          () => crypto.subtle.decrypt(params(id, nonce.value), aes, sealed.value),
        );

        return new TextDecoder().decode(opened);
      }),
  };
};

export type TokenCipher = ReturnType<typeof tokenCipher>;
