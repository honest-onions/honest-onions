import { z } from "@hono/zod-openapi";
import type { schema } from "@honestonions/db";
import { sql } from "drizzle-orm";

// PostgreSQL timestamps have no year zero. An in-memory replan cutoff can still use it.
export const StoredCookInstant = z.iso.datetime().refine((value) => !value.startsWith("0000-"));

/**
 * Date can misread PostgreSQL's space-separated timestamps for years 0001–0099
 * (0001 becomes 2001 and 0013 can be invalid). Read UTC milliseconds instead.
 * Floor in PostgreSQL to keep the correct millisecond even before the epoch.
 */
export function readCookInstant(column: typeof schema.cooks.serveBy | typeof schema.cookEvents.at) {
  return sql`floor(extract(epoch from ${column}) * 1000)`.mapWith((ms: string) => new Date(Number(ms)));
}
