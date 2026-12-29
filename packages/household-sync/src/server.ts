// The server pushes a device's queued edits and pulls what changed since its
// cursor in one transaction under row-level security.
import { schema, withNamespace, type Transaction } from "@honestonions/db";
import { and, eq, gt } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { applyOp, type Op } from "./ops.ts";
import type { Changes } from "./replica.ts";

const { householdSyncClock: clock, householdSyncOps: ops, householdSyncRows: rows } = schema;
const row = { kind: rows.kind, rowId: rows.rowId, fields: rows.fields, deleted: rows.deleted };

export interface LockedClock {
  readonly cursor: number;
  /** Await each edit in order. False for retries and edits to deleted rows, which must skip dependent writes. */
  apply(op: Op): Promise<boolean>;
}

/**
 * Lock before reading any rows a write depends on. The clock stays locked until
 * commit so a reader's cursor never skips a slower writer's rows.
 */
export function withHouseholdSync<T>(
  db: NodePgDatabase,
  namespaceId: string,
  work: (tx: Transaction, locked: LockedClock) => Promise<T>,
): Promise<T> {
  return withNamespace(db, namespaceId, async (tx) => {
    await tx.insert(clock).values({ namespaceId }).onConflictDoNothing();
    const [current] = await tx.select().from(clock).where(eq(clock.namespaceId, namespaceId)).for("update");
    if (current === undefined) throw new Error("the household's clock was not stored");
    let seq = current.seq;

    async function apply(op: Op) {
      const { opId, kind, rowId } = op;
      const [fresh] = await tx
        .insert(ops)
        .values({ namespaceId, opId })
        .onConflictDoNothing()
        .returning({ opId: ops.opId });
      if (!fresh) return false;

      const [before] = await tx
        .select(row)
        .from(rows)
        .where(and(eq(rows.namespaceId, namespaceId), eq(rows.kind, kind), eq(rows.rowId, rowId)));
      const after = applyOp(before, op);
      if (after === before) return false;

      const change = { fields: after.fields, deleted: after.deleted, seq: ++seq };
      await tx
        .insert(rows)
        .values({ namespaceId, kind, rowId, ...change })
        .onConflictDoUpdate({ target: [rows.namespaceId, rows.kind, rows.rowId], set: change });
      return true;
    }

    const result = await work(tx, {
      get cursor() {
        return seq;
      },
      apply,
    });
    if (seq !== current.seq) await tx.update(clock).set({ seq }).where(eq(clock.namespaceId, namespaceId));
    return result;
  });
}

/** Apply each operation at most once and return the latest state of every row changed since the cursor. */
export function sync(
  db: NodePgDatabase,
  household: string,
  request: { readonly cursor: number; readonly ops: readonly Op[] },
): Promise<Changes> {
  return withHouseholdSync(db, household, async (tx, locked) => {
    const { cursor } = request;
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > locked.cursor)
      throw new RangeError("Invalid household cursor");
    for (const op of request.ops) await locked.apply(op);
    const changed = await tx
      .select(row)
      .from(rows)
      .where(and(eq(rows.namespaceId, household), gt(rows.seq, cursor)))
      .orderBy(rows.seq);
    return { cursor: locked.cursor, rows: changed };
  });
}
