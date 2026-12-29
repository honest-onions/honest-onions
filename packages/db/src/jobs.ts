// Background jobs (ADR-001: graphile-worker). The app role can only enqueue, through `hon_enqueue_job()`, so a
// job can join the transaction of the change that caused it. The worker logs in as the migrator, which owns
// graphile-worker's schema; a task reads and writes namespaced rows through `withNamespace()` as the app role.
import { sql } from "drizzle-orm";
import {
  Logger,
  run,
  runOnce,
  type Runner,
  type TaskList,
  type WorkerEventMap,
  type WorkerEvents,
} from "graphile-worker";
import { EventEmitter } from "node:events";
import type { Database } from "./tenancy.ts";

/** graphile-worker's schema, pinned so `GRAPHILE_WORKER_SCHEMA` can't move it. */
export const WORKER_SCHEMA = "graphile_worker";

/** A logger that says nothing: errors reject or are recorded on the job. graphile-worker's default uses `console`. */
export const quietLogger = new Logger(() => () => undefined);

/** Every task the worker runs, by name (`area.verb`). */
export const tasks: TaskList = {
  "system.noop": () => Promise.resolve(),
};

/** Adds a job to the queue. Inside a transaction, the job exists exactly when the transaction commits. */
export async function enqueueJob(db: Database, task: string, payload: Record<string, unknown> = {}): Promise<void> {
  await db.execute(sql`select hon_enqueue_job(${task}, ${JSON.stringify(payload)}::jsonb)`);
}

const options = (connectionString: string, taskList: TaskList) => ({
  connectionString,
  schema: WORKER_SCHEMA,
  taskList,
  logger: quietLogger,
});

type QueueErrorEvent = WorkerEventMap["worker:getJob:error" | "pool:fatalError"];

/**
 * Runs due jobs and waits for each outcome to be recorded. `connectionString` logs in as `hon_migrator`.
 * Rejects if the queue cannot claim a job or record its outcome. Task failures stay queued for retry.
 * Each job and the final empty check open a fresh Graphile pool. Use startWorker for sustained work.
 */
export async function runDueJobs(connectionString: string, taskList: TaskList = tasks): Promise<void> {
  for (;;) {
    // Graphile Worker 0.18 can claim another job before recording the last one. Stop after one
    // task so a failed queue write cannot strand later jobs with the worker's lock.
    const events: WorkerEvents = new EventEmitter();
    const result: { consumed: boolean; fatal?: QueueErrorEvent } = { consumed: false };
    events.once("job:complete", ({ worker }) => {
      result.consumed = true;
      void worker.release();
    });
    // Graphile can resolve runOnce after a failed claim or a failed queue write during shutdown.
    const rememberError = (event: QueueErrorEvent) => {
      result.fatal ??= event;
    };
    events.once("worker:getJob:error", rememberError);
    events.once("pool:fatalError", rememberError);
    // Zero enables batching on the next tick. Shutdown drains both kinds of batched write.
    await runOnce({
      ...options(connectionString, taskList),
      events,
      preset: { worker: { concurrentJobs: 1, completeJobBatchDelay: 0, failJobBatchDelay: 0 } },
    });
    if (result.fatal) throw result.fatal.error;
    if (!result.consumed) return;
  }
}

/** Starts a worker that runs jobs until `stop()`. `connectionString` logs in as `hon_migrator`. */
export function startWorker(connectionString: string, taskList: TaskList = tasks): Promise<Runner> {
  return run(options(connectionString, taskList));
}
