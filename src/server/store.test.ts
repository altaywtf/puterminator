import { Cause, Effect, Exit, Logger } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { activityMachine } from "./chat/activity-machine";
import Puterminator, {
  backgroundRunner,
  DO_CLASS_NAME,
  POOL_NAME,
  RECOVERY_CALLBACK,
  RULE_CALLBACK,
} from "./agent";
import { planMachine } from "./plans/plan-machine";
import { ruleMachine } from "./rules/rule-machine";
import { makeStore } from "./store";
import type { Sql } from "./store";
import { testCipher } from "./testing/cipher";
import { memorySql } from "./testing/sqlite";
import type { TokenCipher } from "./token-cipher";

const V1_TABLES = [
  "archived_messages",
  "cf_agents_state",
  "feedback_sent",
  "file_mime",
  "files",
  "messages",
  "plans",
  "pool_spend",
  "rules",
  "secrets",
  "usage",
] as const;

type MachineStateNode = {
  readonly id: string;
  readonly after: ReadonlyArray<unknown>;
  readonly states: Record<string, MachineStateNode>;
  readonly config: { readonly after?: unknown };
};

const afterStates = (node: MachineStateNode): Array<string> => [
  ...(node.after.length > 0 || node.config.after !== undefined ? [node.id] : []),
  ...Object.values(node.states).flatMap(afterStates),
];

it("reports background failures once through the captured logger and keeps the original exits", async () => {
  const reports: Array<unknown> = [];

  const logger = Logger.make(({ logLevel, message, cause }) =>
    reports.push([logLevel, message, Cause.squash(cause)]),
  );

  const run = await Effect.runPromise(
    backgroundRunner.pipe(Effect.provide(Logger.layer([logger]))),
  );

  const crash = new Error("storage failed");

  expect(Exit.isFailure(await run("cancel rule", Effect.die(crash)))).toBe(true);
  expect(Exit.isFailure(await run("refresh", Effect.fail("failed")))).toBe(true);
  await run("stop", Effect.interrupt);
  await run("done", Effect.void);

  expect(reports).toEqual([
    ["Error", ["background cancel rule failed"], crash],
    ["Error", ["background refresh failed"], "failed"],
  ]);
});

describe("store", () => {
  it("keeps the v1 files table writable by an earlier release while snapshots carry MIME types", () => {
    const sql = memorySql();
    sql.exec(`CREATE TABLE files (
    id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT NOT NULL, path TEXT NOT NULL, depth INTEGER NOT NULL,
    size INTEGER NOT NULL, file_type TEXT NOT NULL, extension TEXT, crc32 TEXT, created_at TEXT NOT NULL, first_accessed_at TEXT)`);
    sql.exec(
      "INSERT INTO files VALUES (4, 0, 'Alvex.mkv', '/Alvex.mkv', 1, 1, 'VIDEO', 'mkv', NULL, '2026-01-01', NULL)",
    );

    const store = makeStore(sql, testCipher());
    expect(store.snapshot()).toMatchObject([{ id: 4, path: "/Alvex.mkv", content_type: null }]);

    store.saveSnapshot([{ ...store.snapshot()[0]!, content_type: "video/x-matroska" }], 0);
    expect(makeStore(sql, testCipher()).snapshot()).toMatchObject([
      { id: 4, content_type: "video/x-matroska" },
    ]);

    sql.exec("DELETE FROM files");
    sql.exec(
      "INSERT INTO files VALUES (5, 0, 'Haze.mkv', '/Haze.mkv', 1, 1, 'VIDEO', 'mkv', NULL, '2026-01-01', NULL)",
    );
    expect(store.snapshot()).toMatchObject([{ id: 5, content_type: null }]);
  });

  it("keeps the v1 SQLite table names and Durable Object persistence constants frozen", () => {
    const sql = memorySql();
    makeStore(sql, testCipher());

    const tables = sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .map((row) => row.name);

    expect(tables).toEqual(V1_TABLES);
    expect({
      className: DO_CLASS_NAME,
      ctorName: Puterminator.name,
      pool: POOL_NAME,
      ruleCallback: RULE_CALLBACK,
      recovery: RECOVERY_CALLBACK,
    }).toEqual({
      className: "Puterminator",
      ctorName: "Puterminator",
      pool: "pool",
      ruleCallback: "rule-due",
      recovery: "inference-recovery",
    });
  });

  it("forbids XState after timers in server Durable Object machines", () => {
    for (const [name, machine] of [
      ["planMachine", planMachine],
      ["ruleMachine", ruleMachine],
      ["activityMachine", activityMachine],
    ] as const) {
      expect([name, afterStates(machine.root)]).toEqual([name, []]);
    }
  });
});

describe("put.io token at rest", () => {
  const TOKEN = "PUTIOTOKENFIXTURE";

  const storedIn = (sql: Sql) =>
    String(sql.exec("SELECT value FROM secrets WHERE key = 'putio_token'")[0]?.value);

  const write = (sql: Sql, value: string) =>
    sql.exec("INSERT OR REPLACE INTO secrets (key, value) VALUES ('putio_token', ?)", value);

  const saved = async () => {
    const sql = memorySql();
    const store = makeStore(sql, testCipher());
    store.setToken(await Effect.runPromise(store.sealToken(TOKEN)));

    return { sql, store, value: storedIn(sql) };
  };

  const refuses = async (sql: Sql, cipher: TokenCipher, reason: RegExp) => {
    const before = storedIn(sql);
    const store = makeStore(sql, cipher);
    await expect(Effect.runPromise(store.unlockToken)).rejects.toThrow(reason);
    expect(() => store.token()).toThrow("locked");
    expect(storedIn(sql)).toBe(before);
  };

  it("round-trips across a restart under a fresh nonce and never stores the token's bytes", async () => {
    const { sql, store, value } = await saved();
    expect(store.token()).toBe(TOKEN);
    expect(value).toMatch(/^enc:v1:[0-9a-f]{8}:[^:]{16}:[^:]+$/);

    for (const leaked of [TOKEN, btoa(TOKEN).replace(/=+$/, "")])
      expect(value).not.toContain(leaked);

    for (const part of value.split(":").slice(3)) expect(atob(part)).not.toContain(TOKEN);
    expect((await saved()).value).not.toBe(value);

    const restarted = makeStore(sql, testCipher());
    expect(() => restarted.token()).toThrow("locked");
    expect(await Effect.runPromise(restarted.unlockToken)).toBe("encrypted");
    expect(restarted.token()).toBe(TOKEN);
    expect(storedIn(sql)).toBe(value);
  });

  it("encrypts a legacy plaintext row on start and drops the unused download token", async () => {
    const sql = memorySql();
    const store = makeStore(sql, testCipher());
    write(sql, TOKEN);
    store.setSecret("download_token", "OLDDOWNLOAD");

    expect(await Effect.runPromise(store.unlockToken)).toBe("upgraded");
    expect(store.token()).toBe(TOKEN);
    expect(JSON.stringify(sql.exec("SELECT * FROM secrets"))).not.toMatch(
      /PUTIOTOKENFIXTURE|OLDDOWNLOAD/,
    );

    const restarted = makeStore(sql, testCipher());
    expect(await Effect.runPromise(restarted.unlockToken)).toBe("encrypted");
    expect(restarted.token()).toBe(TOKEN);
  });

  it("reopens an upgraded empty token", async () => {
    const sql = memorySql();
    const store = makeStore(sql, testCipher());
    write(sql, "");
    expect(await Effect.runPromise(store.unlockToken)).toBe("upgraded");

    const restarted = makeStore(sql, testCipher());
    expect(await Effect.runPromise(restarted.unlockToken)).toBe("encrypted");
    expect(restarted.token()).toBe("");
  });

  it("does not restore a legacy token that sign-out deleted during the upgrade", async () => {
    const sql = memorySql();
    const store = makeStore(sql, testCipher());
    write(sql, TOKEN);
    const upgrading = Effect.runPromise(store.unlockToken);
    store.deleteToken();
    await upgrading;
    expect(store.token()).toBeNull();
  });

  it("refuses another key and leaves the row as it was", async () => {
    await refuses((await saved()).sql, testCipher("user-a", 2), /another TOKEN_ENCRYPTION_KEY/);
  });

  it("refuses a row moved from another user", async () => {
    await refuses((await saved()).sql, testCipher("user-b"), /belongs to another user/);
  });

  it("refuses altered ciphertext, nonce and envelope versions", async () => {
    const { sql, value } = await saved();
    const flip = (text: string) => (text.startsWith("A") ? "B" : "A") + text.slice(1);
    const [prefix = "", version = "", id = "", nonce = "", sealed = ""] = value.split(":");

    for (const [parts, reason] of [
      [[prefix, version, id, nonce, flip(sealed)], /altered/],
      [[prefix, version, id, flip(nonce), sealed], /altered/],
      [[prefix, "v2", id, nonce, sealed], /unknown format/],
      [[prefix, version, id, nonce], /unknown format/],
    ] as const) {
      write(sql, parts.join(":"));
      await refuses(sql, testCipher(), reason);
    }
  });
});
