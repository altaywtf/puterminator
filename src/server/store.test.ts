import { describe, expect, it } from "vitest";
import { activityMachine } from "./activity-machine";
import Puterminator, { DO_CLASS_NAME, POOL_NAME, RULE_CALLBACK } from "./agent";
import { planMachine } from "./plan-machine";
import { ruleMachine } from "./rule-machine";
import { makeStore } from "./store";
import { memorySql } from "./testing/sqlite";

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

describe("store", () => {
  it("keeps the v1 files table writable by an earlier release while snapshots carry MIME types", () => {
    const sql = memorySql();
    sql.exec(`CREATE TABLE files (
    id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT NOT NULL, path TEXT NOT NULL, depth INTEGER NOT NULL,
    size INTEGER NOT NULL, file_type TEXT NOT NULL, extension TEXT, crc32 TEXT, created_at TEXT NOT NULL, first_accessed_at TEXT)`);
    sql.exec("INSERT INTO files VALUES (4, 0, 'Alvex.mkv', '/Alvex.mkv', 1, 1, 'VIDEO', 'mkv', NULL, '2026-01-01', NULL)");

    const store = makeStore(sql);
    expect(store.snapshot()).toMatchObject([{ id: 4, path: "/Alvex.mkv", content_type: null }]);

    store.saveSnapshot([{ ...store.snapshot()[0]!, content_type: "video/x-matroska" }], 0);
    expect(makeStore(sql).snapshot()).toMatchObject([{ id: 4, content_type: "video/x-matroska" }]);

    sql.exec("DELETE FROM files");
    sql.exec("INSERT INTO files VALUES (5, 0, 'Haze.mkv', '/Haze.mkv', 1, 1, 'VIDEO', 'mkv', NULL, '2026-01-01', NULL)");
    expect(store.snapshot()).toMatchObject([{ id: 5, content_type: null }]);
  });

  it("keeps the v1 SQLite table names and Durable Object persistence constants frozen", () => {
    const sql = memorySql();
    makeStore(sql);

    const tables = sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .map((row) => row.name);

    expect(tables).toEqual(V1_TABLES);
    expect({ className: DO_CLASS_NAME, ctorName: Puterminator.name, pool: POOL_NAME, ruleCallback: RULE_CALLBACK }).toEqual({
      className: "Puterminator",
      ctorName: "Puterminator",
      pool: "pool",
      ruleCallback: "rule-due",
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
