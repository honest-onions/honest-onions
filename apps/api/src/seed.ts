// Seeds the operator's household for local development (`pnpm db:seed`): prints its id, and an owner invite
// unless it already has an owner.
import { drizzle } from "drizzle-orm/node-postgres";
import { requiredEnv } from "./env.ts";
import { inviteExpiry } from "./auth.ts";
import { seedHousehold } from "./household.ts";

const db = drizzle(requiredEnv("DATABASE_URL"));
const name = process.env["HOUSEHOLD_NAME"] ?? "Home";
const { householdId, token } = await seedHousehold(db, { name, expiresAt: inviteExpiry() });
process.stdout.write(`household ${householdId}\n`);
process.stdout.write(token === undefined ? "an owner already exists; no invite made\n" : `owner invite ${token}\n`);
await db.$client.end();
