// Shared by the API and the mobile transport. Keep this entry point independent
// of the HTTP framework and database driver.
import { z } from "zod";

export const MAX_GROCERY_OPS = 256;

// Hono adds OpenAPI methods to Zod before the API constructs its schemas.
// A device can load this module first in an in-process exchange.
export function syncScopeSchema() {
  return z.strictObject({
    account: z.string().min(1).max(256).describe("User ID for this cache."),
    household: z.uuid().toLowerCase().describe("Household ID for this cache."),
  });
}

export function groceryExchangeSchemas() {
  const uuid = z.uuid().toLowerCase();
  const cursor = z.number().int().min(0).max(2_147_483_647);
  const row = { kind: z.literal("grocery"), rowId: uuid };
  const target = { ...row, opId: uuid };
  const text = z
    .string()
    .max(1024)
    .refine((s) => s.trim() !== "" && s.isWellFormed() && !s.includes("\0"));
  const fields = z.union([
    z.strictObject({ text }),
    z.strictObject({ checked: z.boolean() }),
    z.strictObject({ text, checked: z.boolean() }),
  ]);
  const operation = z.discriminatedUnion("type", [
    z.strictObject({ ...target, type: z.literal("put"), fields }),
    z.strictObject({ ...target, type: z.literal("delete") }),
  ]);
  const request = syncScopeSchema().extend({
    cursor,
    ops: z
      .array(operation)
      .max(MAX_GROCERY_OPS)
      .refine((ops) => new Set(ops.map((op) => op.opId)).size === ops.length),
  });

  const changes = z.strictObject({
    cursor,
    rows: z.array(
      z.discriminatedUnion("deleted", [
        z.strictObject({
          ...row,
          deleted: z.literal(false),
          fields: z.strictObject({ text: z.string(), checked: z.boolean().optional() }),
        }),
        z.strictObject({ ...row, deleted: z.literal(true), fields: z.strictObject({}) }),
      ]),
    ),
  });
  return { request, changes };
}
