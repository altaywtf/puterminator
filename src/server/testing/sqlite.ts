import { DatabaseSync } from "node:sqlite";
import { Schema } from "effect";
import type { Sql } from "../store";

const decodeRow = Schema.decodeUnknownSync(
  Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Finite, Schema.Null, Schema.Uint8Array]),
  ),
);

export const memorySql = (): Sql => {
  const db = new DatabaseSync(":memory:");

  return {
    exec: (query, ...bindings) =>
      db
        .prepare(query)
        .all(...bindings)
        .map((row) => decodeRow(row)),
    transaction: (body) => {
      db.exec("BEGIN");

      try {
        const result = body();
        db.exec("COMMIT");

        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
};
