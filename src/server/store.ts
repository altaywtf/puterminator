import { Effect, Option, Schema } from "effect";
import { PlanRecord } from "../shared/actions";
import { AgentState, Folder, initialAgentState, MessageParam } from "../shared/contract";
import { FolderGuards } from "./rules/rules";
import type { WalkedFile } from "./library/tree";
import { isSealed } from "./token-cipher";
import type { TokenCipher } from "./token-cipher";

type SqlValue = string | number | null;

type Row = Record<string, SqlValue | ArrayBuffer | Uint8Array>;

/**
 * Synchronous SQLite, as Durable Object storage and node:sqlite both are. One statement per call.
 */
export interface Sql {
  readonly exec: (query: string, ...bindings: Array<SqlValue>) => Array<Row>;
  readonly transaction: <A>(body: () => A) => A;
}

const AGENTS_SDK_STATE_ROW_ID = "cf_state_row_id";

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(AgentState));
const encodeState = Schema.encodeSync(Schema.fromJsonString(AgentState));
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(MessageParam));
const encodeMessage = Schema.encodeSync(Schema.fromJsonString(MessageParam));

/** A plan as the server keeps it: the record the browser sees, its lifecycle machine's snapshot as JSON, the put.io
    ids it acts on, each file's folder id when proposed, the target folder it was made in, and whether the model has
    been told how its run went. Plans saved before the machine have no snapshot and resume from `record.status`. */
export const StoredRecord = Schema.Struct({
  record: PlanRecord,
  machine: Schema.optionalKey(Schema.String),
  ids: Schema.Record(Schema.String, Schema.Finite),
  parents: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  folder: Schema.optionalKey(Folder),
  rule: Schema.optionalKey(Schema.String),
  guards: Schema.optionalKey(FolderGuards),
  reported: Schema.Boolean,
});

export type StoredRecord = typeof StoredRecord.Type;

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(StoredRecord));
const encodeRecord = Schema.encodeSync(Schema.fromJsonString(StoredRecord));

type SqlCell = Row[string] | undefined;

const str = String;
const strOrNull = (v: SqlCell) => (v == null ? null : str(v));
const num = Number;

export type SealedToken = { readonly token: string; readonly envelope: string };

export const month = (now: number) => new Date(now).toISOString().slice(0, 7);

/** The v1 tables and the Agents SDK state row, unchanged, so adopted Durable Objects keep their data. Run `unlockToken` before reading a saved token. */
export const makeStore = (sql: Sql, cipher: TokenCipher) => {
  sql.exec("CREATE TABLE IF NOT EXISTS cf_agents_state (id TEXT PRIMARY KEY NOT NULL, state TEXT)");
  sql.exec("CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS usage (month TEXT PRIMARY KEY, tokens INTEGER NOT NULL)");
  sql.exec(
    "CREATE TABLE IF NOT EXISTS pool_spend (month TEXT NOT NULL, user TEXT NOT NULL, tokens INTEGER NOT NULL, PRIMARY KEY (month, user))",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS archived_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL)",
  );
  sql.exec(`CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT NOT NULL, path TEXT NOT NULL, depth INTEGER NOT NULL,
    size INTEGER NOT NULL, file_type TEXT NOT NULL, extension TEXT, crc32 TEXT, created_at TEXT NOT NULL, first_accessed_at TEXT)`);
  sql.exec("CREATE TABLE IF NOT EXISTS file_mime (id INTEGER PRIMARY KEY, content_type TEXT)");
  sql.exec(
    "CREATE TABLE IF NOT EXISTS plans (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, json TEXT NOT NULL)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS feedback_sent (day TEXT PRIMARY KEY, count INTEGER NOT NULL)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS rules (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, machine TEXT NOT NULL)",
  );

  const storedToken = () =>
    strOrNull(sql.exec("SELECT value FROM secrets WHERE key = 'putio_token'")[0]?.value);

  let unlocked: SealedToken | null = null;

  return {
    loadState: (now: number): AgentState => {
      const raw = sql.exec(
        "SELECT state FROM cf_agents_state WHERE id = ?",
        AGENTS_SDK_STATE_ROW_ID,
      )[0]?.state;

      return Option.getOrElse(decodeState(raw), () => initialAgentState(month(now)));
    },
    takeFeedbackSlot: (day: string, perDay: number): boolean => {
      const sent = Number(
        sql.exec("SELECT count FROM feedback_sent WHERE day = ?", day)[0]?.count ?? 0,
      );

      if (sent >= perDay) return false;
      sql.exec("DELETE FROM feedback_sent WHERE day <> ?", day);
      sql.exec("INSERT OR REPLACE INTO feedback_sent (day, count) VALUES (?, ?)", day, sent + 1);

      return true;
    },
    returnFeedbackSlot: (day: string) => {
      sql.exec("UPDATE feedback_sent SET count = max(count - 1, 0) WHERE day = ?", day);
    },
    saveState: (state: AgentState) => {
      sql.exec(
        "INSERT OR REPLACE INTO cf_agents_state (id, state) VALUES (?, ?)",
        AGENTS_SDK_STATE_ROW_ID,
        encodeState(state),
      );
    },

    token: (): string | null => {
      const stored = storedToken();

      if (stored === null) return null;

      if (stored !== unlocked?.envelope) throw new Error("The stored put.io token is locked");

      return unlocked.token;
    },
    unlockToken: Effect.gen(function* () {
      sql.exec("DELETE FROM secrets WHERE key = 'download_token'");
      const stored = storedToken();

      if (stored === null) return "none" as const;

      if (isSealed(stored)) {
        unlocked = { envelope: stored, token: yield* cipher.open(stored) };

        return "encrypted" as const;
      }

      const envelope = yield* cipher.seal(stored);
      sql.exec(
        "UPDATE secrets SET value = ? WHERE key = 'putio_token' AND value = ?",
        envelope,
        stored,
      );
      unlocked = { envelope, token: stored };

      return "upgraded" as const;
    }),
    sealToken: (token: string) =>
      cipher.seal(token).pipe(Effect.map((envelope): SealedToken => ({ token, envelope }))),
    setToken: (sealed: SealedToken) => {
      sql.exec(
        "INSERT OR REPLACE INTO secrets (key, value) VALUES ('putio_token', ?)",
        sealed.envelope,
      );
      unlocked = sealed;
    },
    deleteToken: () => {
      sql.exec("DELETE FROM secrets WHERE key IN ('putio_token', 'download_token')");
    },
    deleteUserData: (keepMonth: string, eraseGeneration?: number) =>
      sql.transaction(() => {
        for (const table of [
          "messages",
          "archived_messages",
          "files",
          "file_mime",
          "plans",
          "rules",
          "cf_agents_state",
          "feedback_sent",
        ])
          sql.exec(`DELETE FROM ${table}`);
        sql.exec(
          "DELETE FROM secrets WHERE key NOT IN ('session_gen', 'inference_pending', 'inference_sequence', 'inference_review')",
        );

        if (eraseGeneration !== undefined) {
          sql.exec(
            "INSERT OR REPLACE INTO secrets (key, value) VALUES ('inference_erase', ?), ('session_gen', ?)",
            String(eraseGeneration),
            String(eraseGeneration),
          );
          sql.exec(
            "INSERT INTO secrets (key, value) SELECT 'inference_cleanup', json_extract(value, '$.key') FROM secrets WHERE key = 'inference_pending' AND json_valid(value)",
          );
        }

        sql.exec("DELETE FROM usage WHERE month != ?", keepMonth);
      }),
    secret: (key: string): string | null =>
      strOrNull(sql.exec("SELECT value FROM secrets WHERE key = ?", key)[0]?.value),
    setSecret: (key: string, value: string) => {
      sql.exec("INSERT OR REPLACE INTO secrets (key, value) VALUES (?, ?)", key, value);
    },
    finishErasure: (generation: number) => {
      sql.exec(
        "DELETE FROM secrets WHERE key = 'inference_erase' AND value = ?",
        String(generation),
      );
    },
    finishCleanup: (key: string) => {
      sql.exec("DELETE FROM secrets WHERE key = 'inference_cleanup' AND value = ?", key);
    },
    reserveInference: (reservation: string) =>
      sql.transaction(() => {
        sql.exec("INSERT INTO secrets (key, value) VALUES ('inference_pending', ?)", reservation);

        return num(
          sql.exec(
            "INSERT INTO secrets (key, value) VALUES ('inference_sequence', '1') ON CONFLICT(key) DO UPDATE SET value = value + 1 RETURNING value",
          )[0]?.value,
        );
      }),
    rejectInference: (reservation: string) => {
      sql.exec("DELETE FROM secrets WHERE key = 'inference_pending' AND value = ?", reservation);
    },
    absorbInference: (reservation: string, key: string, at: number) =>
      sql.transaction(() => {
        if (
          !sql.exec(
            "DELETE FROM secrets WHERE key = 'inference_pending' AND value = ? RETURNING key",
            reservation,
          ).length
        )
          return false;
        sql.exec(
          "INSERT INTO secrets (key, value) VALUES (?, json_set(?, '$.absorbedAt', ?))",
          `inference_absorbed:${key}`,
          reservation,
          at,
        );

        return true;
      }),
    settle: (reservation: string, m: string, tokens: number, key: string) =>
      sql.transaction(() => {
        if (
          !sql.exec(
            "DELETE FROM secrets WHERE key = 'inference_pending' AND value = ? RETURNING key",
            reservation,
          ).length
        )
          return false;

        if (
          m !== month(Date.now()) &&
          sql.exec("SELECT 1 FROM secrets WHERE key = 'inference_cleanup' AND value = ?", key)
            .length
        )
          return true;
        sql.exec(
          "INSERT INTO usage (month, tokens) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET tokens = tokens + excluded.tokens",
          m,
          tokens,
        );

        return true;
      }),

    thread: () => {
      if (sql.exec("SELECT 1 FROM secrets WHERE key = 'inference_erase'").length)
        throw new Error("History deletion pending");
      const rows = sql.exec("SELECT seq, json FROM messages ORDER BY seq");

      return {
        generation: num(
          sql.exec("SELECT value FROM secrets WHERE key = 'session_gen'")[0]?.value ?? 0,
        ),
        first: num(rows[0]?.seq ?? 0),
        rows: rows.map((row) => str(row.json)),
      };
    },
    history: (): Array<MessageParam> =>
      sql
        .exec("SELECT json FROM messages ORDER BY seq")
        .flatMap((r) => Option.toArray(decodeMessage(str(r.json)))),
    append: (m: MessageParam) => {
      sql.exec("INSERT INTO messages (json) VALUES (?)", encodeMessage(m));
    },

    archiveHistory: () => {
      sql.exec("INSERT INTO archived_messages (json) SELECT json FROM messages ORDER BY seq");
      sql.exec("DELETE FROM messages");
    },

    used: (m: string): number =>
      num(sql.exec("SELECT tokens FROM usage WHERE month = ?", m)[0]?.tokens ?? 0),
    charge: (m: string, tokens: number) => {
      sql.exec(
        "INSERT INTO usage (month, tokens) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET tokens = tokens + excluded.tokens",
        m,
        tokens,
      );
    },

    plans: (): Array<StoredRecord> =>
      sql
        .exec("SELECT json FROM plans ORDER BY seq")
        .flatMap((r) => Option.toArray(decodeRecord(str(r.json)))),
    savePlan: (p: StoredRecord) => {
      sql.exec(
        "INSERT INTO plans (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
        p.record.plan.id,
        encodeRecord(p),
      );
    },

    rules: (): Array<string> =>
      sql.exec("SELECT machine FROM rules ORDER BY seq").map((r) => str(r.machine)),
    saveRule: (id: string, machine: string) => {
      sql.exec(
        "INSERT INTO rules (id, machine) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET machine = excluded.machine",
        id,
        machine,
      );
    },
    deleteRule: (id: string) => {
      sql.exec("DELETE FROM rules WHERE id = ?", id);
    },

    snapshot: (): Array<WalkedFile> =>
      sql
        .exec("SELECT files.*, file_mime.content_type FROM files LEFT JOIN file_mime USING (id)")
        .map((r) => ({
          id: num(r.id),
          parent_id: r.parent_id == null ? null : num(r.parent_id),
          name: str(r.name),
          path: str(r.path),
          depth: num(r.depth),
          size: num(r.size),
          file_type: str(r.file_type),
          content_type: strOrNull(r.content_type),
          extension: strOrNull(r.extension),
          crc32: strOrNull(r.crc32),
          created_at: str(r.created_at),
          first_accessed_at: strOrNull(r.first_accessed_at),
        })),
    saveSnapshot: (files: ReadonlyArray<WalkedFile>, rootId: number) =>
      sql.transaction(() => {
        sql.exec("DELETE FROM files");
        sql.exec("DELETE FROM file_mime");
        sql.exec(
          "INSERT OR REPLACE INTO secrets (key, value) VALUES ('snapshot_root', ?)",
          String(rootId),
        );

        for (const f of files) {
          sql.exec(
            "INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            f.id,
            f.parent_id,
            f.name,
            f.path,
            f.depth,
            f.size,
            f.file_type,
            f.extension,
            f.crc32,
            f.created_at,
            f.first_accessed_at,
          );
          sql.exec("INSERT INTO file_mime (id, content_type) VALUES (?, ?)", f.id, f.content_type);
        }
      }),
  };
};

export type Store = ReturnType<typeof makeStore>;
