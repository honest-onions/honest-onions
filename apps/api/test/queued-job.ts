import type { TestDatabase } from "@honestonions/db/testing";

/** Report a stalled test job without disclosing payloads, identifiers or error text. */
export async function failQueuedJob({ migrator }: TestDatabase, id: string): Promise<never> {
  const { rows } = await migrator.query(
    `select attempts, run_at <= now() as due,
            locked_at is not null as locked, last_error is not null as "hasError"
       from graphile_worker._private_jobs
      where payload->>'importId' = $1 or payload->>'conversionId' = $1
      order by id`,
    [id],
  );
  throw new Error(`Still queued after runDueJobs. Matching jobs ${JSON.stringify(rows)}`);
}
