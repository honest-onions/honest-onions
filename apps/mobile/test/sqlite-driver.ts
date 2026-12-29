/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { sqliteDevice, type SnapshotDatabase } from "../src/sqlite.ts";

export function openConnection(file: string) {
  const db = new DatabaseSync(file);
  const connection: SnapshotDatabase = {
    isInTransactionSync: () => db.isTransaction,
    getFirstSync: (sql, ...parameters) => db.prepare(sql).get(...parameters) ?? null,
    runSync(sql, ...parameters) {
      return { changes: Number(db.prepare(sql).run(...parameters).changes) };
    },
  };
  return { db, connection };
}

export function openDevice(file: string) {
  const { db, connection } = openConnection(file);
  return { db, device: sqliteDevice(connection) };
}
