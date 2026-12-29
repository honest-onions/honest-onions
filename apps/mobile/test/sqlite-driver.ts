/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { sqliteDevice } from "../src/sqlite.ts";

export function openDevice(file: string) {
  const db = new DatabaseSync(file);
  const device = sqliteDevice({
    isInTransactionSync: () => db.isTransaction,
    getFirstSync: (sql, ...parameters) => db.prepare(sql).get(...parameters) ?? null,
    runSync(sql, ...parameters) {
      return { changes: Number(db.prepare(sql).run(...parameters).changes) };
    },
  });
  return { db, device };
}
