// Saving is explicit and independent of shopping. A Product keeps one balance
// across grocery lists, but every write must name a current unchecked item.
import { randomUUID } from "node:crypto";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { schema, type Transaction } from "@honestonions/db";
import { usablePantryQuantity } from "@honestonions/engines/scale";
import { isCanonicalQuantity, parseQuantity, ProductId } from "@honestonions/recipe-schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { groceries } from "../groceries.ts";
import { problem, problemResponses } from "../problems.ts";
import { withMemberSync } from "./household.ts";
import { skuActor, SkuBinding } from "./skus.ts";

export const StockQuantity = z
  .string()
  .max(256, { abort: true })
  .refine((value) => isCanonicalQuantity(value) && usablePantryQuantity(parseQuantity(value)))
  .openapi({ description: "Usable stock as an exact canonical quantity, such as 250 g." });

const query = z.object({ household: z.uuid().openapi({ description: "Household on the displayed grocery list." }) });
const balance = z.strictObject({ product: ProductId, qty: StockQuantity });
const change = balance.extend({
  id: z.uuid().toLowerCase().openapi({ description: "Current unchecked grocery item for this Product." }),
  revision: z.number().int().min(1).max(2_147_483_647).openapi({
    description: "Revision loaded with this item and its balance. Changes to either invalidate the revision.",
  }),
});
const pantry = z
  .object({
    stock: z.array(change.extend({ qty: StockQuantity.nullable() })),
    session: z.object({ accountId: z.string(), householdId: z.uuid(), binding: SkuBinding }).optional(),
  })
  .openapi("HouseholdPantry");
const edits = z.strictObject({
  binding: SkuBinding.optional(),
  stock: z
    .array(change)
    .min(1)
    .max(256)
    .refine((items) => new Set(items.map((entry) => entry.id)).size === items.length)
    .refine((items) => new Set(items.map((entry) => entry.product)).size === items.length),
});

const loadPantry = createRoute({
  method: "get",
  path: "/api/v1/household/pantry",
  operationId: "loadPantry",
  tags: ["household"],
  summary: "Load household balances for unchecked grocery Products",
  description:
    "A null quantity means no balance has been recorded. Loading never changes the shopping list. Set session=true for the signed-in account, household and package binding.",
  request: { query: query.extend({ session: z.literal("true").optional() }) },
  responses: {
    200: { description: "Current balances.", content: { "application/json": { schema: pantry } } },
    ...problemResponses,
  },
});

const savePantry = createRoute({
  method: "patch",
  path: "/api/v1/household/pantry",
  operationId: "savePantry",
  tags: ["household"],
  summary: "Save current usable stock for selected Products",
  description:
    "Send only changed items, once per Product. Zero records none on hand. A stale revision refuses the entire save with 409. Include the binding from the pantry or package read to reject a changed session with 403.",
  request: { query, body: { required: true, content: { "application/json": { schema: edits } } } },
  responses: {
    200: { description: "Saved balances and new revisions.", content: { "application/json": { schema: pantry } } },
    ...problemResponses,
  },
});

const kind = "pantry";

/** Always read after taking the household lock, even for a first save. */
async function currentStock(tx: Transaction, household: string, ids?: string[]) {
  const items = (await groceries(tx, household, ids)).flatMap(({ id, product, seq, checked }) =>
    product && !checked ? [{ id, product, seq }] : [],
  );
  if (items.length === 0) return [];
  const rows = schema.householdSyncRows;
  const stored = await tx
    .select({ rowId: rows.rowId, seq: rows.seq, fields: rows.fields })
    .from(rows)
    .where(
      and(
        eq(rows.namespaceId, household),
        eq(rows.kind, kind),
        eq(rows.deleted, false),
        inArray(
          sql<string>`${rows.fields} ->> 'product'`,
          items.map(({ product }) => product),
        ),
      ),
    );
  const byProduct = new Map<string, { rowId: string; seq: number; qty: string }>();
  for (const { rowId, seq, fields } of stored) {
    const { product, qty } = balance.parse(fields);
    if (byProduct.has(product)) throw new Error("Duplicate pantry balance");
    byProduct.set(product, { rowId, seq, qty });
  }

  return items.map(({ id, product, seq }) => {
    const saved = byProduct.get(product);
    // Both kinds share one increasing clock. A later edit to either row
    // therefore advances this revision, even when it restores an old value.
    const revision = Math.max(seq, saved?.seq ?? 0);
    return { rowId: saved?.rowId, entry: { id, product, revision, qty: saved?.qty ?? null } };
  });
}

export function registerPantry(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openapi(loadPantry, async (c) => {
    const { household, session } = c.req.valid("query");
    const actor = skuActor(c, household);
    if (!actor) return problem(c, "unauthorized");
    const current = await withMemberSync(
      db,
      actor.userId,
      household,
      (tx) => currentStock(tx, household),
      actor.sessionId,
    );
    if (!current) return problem(c, "not-found");
    c.header("Cache-Control", "private, no-store");
    const stock = current.map(({ entry }) => entry);
    if (!session) return c.json({ stock }, 200);
    return c.json({ stock, session: { accountId: actor.userId, householdId: household, binding: actor.bind() } }, 200);
  });

  app.openapi(savePantry, async (c) => {
    const { household } = c.req.valid("query");
    const actor = skuActor(c, household);
    if (!actor) return problem(c, "unauthorized");
    const { stock, binding } = c.req.valid("json");
    // Older clients send stock alone. A bound edit must still have the login
    // that loaded the balances, even if the cookie changed just before PATCH.
    if (binding !== undefined && binding !== actor.bind()) return problem(c, "forbidden");
    const result = await withMemberSync(
      db,
      actor.userId,
      household,
      async (tx, locked) => {
        const current = await currentStock(
          tx,
          household,
          stock.map(({ id }) => id),
        );
        const byId = new Map(current.map((item) => [item.entry.id, item]));
        const writes = [];
        for (const edit of stock) {
          const item = byId.get(edit.id);
          if (!item || item.entry.product !== edit.product) return "not-found" as const;
          if (item.entry.revision !== edit.revision) return "conflict" as const;
          writes.push({ rowId: item.rowId ?? randomUUID(), id: edit.id, product: item.entry.product, qty: edit.qty });
        }

        const saved = [];
        for (const { rowId, id, product, qty } of writes) {
          const fields = { product, qty };
          if (!(await locked.apply({ type: "put", opId: randomUUID(), kind, rowId, fields })))
            throw new Error("Pantry write failed");
          saved.push({ id, ...fields, revision: locked.cursor });
        }
        return saved;
      },
      actor.sessionId,
    );
    if (!result) return problem(c, binding === undefined ? "not-found" : "forbidden");
    if (typeof result === "string") return problem(c, result);
    return c.json({ stock: result }, 200);
  });
}
