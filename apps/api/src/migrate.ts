// Brings the database up to date, then exits: the deploy runs this before it rolls out a new API revision.
import { migrate } from "@honestonions/db";
import { requiredEnv } from "./env.ts";

await migrate(requiredEnv("WORKER_DATABASE_URL"));
process.stdout.write(`${JSON.stringify({ level: "info", msg: "migrations applied" })}\n`);
