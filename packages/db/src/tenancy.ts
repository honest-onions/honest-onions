// Namespaces are tenants (ADR-001): a row of a namespace is visible only inside `withNamespace()`, which
// Postgres enforces with row-level security. App code still filters by namespace itself (RLS plus app checks).
import { is, sql } from "drizzle-orm";
import { NodePgTransaction, type NodePgDatabase, type NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import { pgPolicy, uuid, type PgDatabase } from "drizzle-orm/pg-core";

/** A Drizzle database or transaction. */
export type Database = PgDatabase<NodePgQueryResultHKT>;

export type Transaction = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

/** The column every namespaced table has: `namespace_id uuid not null`. */
export const namespaceId = () => uuid("namespace_id").notNull();

/** The policy name the conventions test requires on every table with a `namespace_id`. */
export const TENANT_POLICY = "tenant_isolation";

const tenantCheck = sql`namespace_id = hon_namespace_id()`;

/** The row-level security policy of a namespaced table. */
export const tenantPolicy = () => pgPolicy(TENANT_POLICY, { using: tenantCheck, withCheck: tenantCheck });

/**
 * Runs `work` in a transaction that sees (and can write) only `namespace`'s rows. The setting is local to the
 * transaction, so a pooled connection carries nothing over. A nested call restores its caller's scope.
 */
export function withNamespace<T>(
  db: NodePgDatabase,
  namespace: string,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    // RELEASE SAVEPOINT retains SET LOCAL changes. Only a nested call
    // needs to save and restore the prior setting. ROLLBACK TO SAVEPOINT
    // already restores it on error, including after a failed SQL statement.
    const prior = is(db, NodePgTransaction)
      ? await tx.execute<{ tenant: string | null }>(sql`select current_setting('hon.namespace_id', true) as tenant`)
      : undefined;
    await tx.execute(sql`select set_config('hon.namespace_id', ${namespace}, true)`);
    const result = await work(tx);
    if (prior) await tx.execute(sql`select set_config('hon.namespace_id', ${prior.rows[0]?.tenant ?? ""}, true)`);
    return result;
  });
}
