import { randomUUID } from "node:crypto";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { schema, withNamespace } from "@honestonions/db";
import { expand } from "@honestonions/engines/core";
import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import {
  BatchOperations,
  CookBatchAssignment,
  cookBatches,
  offeredSelections,
  savedBatchSelections,
} from "../cook-batches.ts";
import { problem, problemResponses } from "../problems.ts";
import { loadRecipe } from "../recipes.ts";
import { invalidField, requireHousehold } from "../request.ts";

const CookBatches = z
  .object({
    revision: z.uuid().nullable(),
    confirmed: z.boolean().openapi({ description: "Whether this Cook started with a confirmed kitchen." }),
    operations: z.array(
      z.object({
        path: z.string(),
        text: z.string(),
        slot: z.string(),
        sources: z.array(z.object({ from: z.string(), name: z.string(), amount: z.string().nullable() })),
        items: z.array(z.object({ row: z.int(), unit: z.int(), name: z.string() })),
        from: z.string().optional(),
        assignments: z.array(CookBatchAssignment),
        plan: z
          .object({
            demand: z.string(),
            batches: z.string(),
            rounds: z.string().openapi({ description: "Minimum rounds given repeated use of the assigned items." }),
            consumables: z.array(z.object({ product: z.string(), name: z.string(), qty: z.string() })),
          })
          .optional(),
        issues: z.array(z.string()),
      }),
    ),
  })
  .openapi("CookBatches");

const SaveCookBatches = z
  .strictObject({ expected: z.uuid().nullable(), operations: BatchOperations })
  .openapi("SaveCookBatches");
const path = "/api/v1/cooks/{id}/batches";
const params = z.object({ id: z.string() });
const responses = {
  200: {
    description: "The current selections and any unresolved batch requirements.",
    content: { "application/json": { schema: CookBatches } },
  },
  ...problemResponses,
};

const getCookBatches = createRoute({
  method: "get",
  path,
  operationId: "getCookBatches",
  tags: ["cooks"],
  summary: "Check the Cook's assigned items and usable fill limits",
  request: { params },
  responses,
});

const saveCookBatches = createRoute({
  method: "put",
  path,
  operationId: "saveCookBatches",
  tags: ["cooks"],
  summary: "Replace a Cook's batch assignments",
  description:
    "Use the current revision or null for the first save. Omitted selections are cleared. Stale edits return 409. These choices do not reserve equipment on the timeline.",
  request: { params, body: { required: true, content: { "application/json": { schema: SaveCookBatches } } } },
  responses,
});

const { cooks } = schema;
const match = (household: string, id: string) => and(eq(cooks.namespaceId, household), eq(cooks.id, id));

async function load(db: NodePgDatabase, household: string, id: string) {
  if (!z.uuid().safeParse(id).success) return undefined;
  const [cook] = await withNamespace(db, household, (tx) =>
    tx
      .select({ version: cooks.version, params: cooks.params, choose: cooks.choose, timeline: cooks.timeline })
      .from(cooks)
      .where(match(household, id)),
  );
  if (!cook) return undefined;
  const loaded = await loadRecipe(db, household, cook.version);
  if (!loaded) return undefined;
  const exp = expand(loaded.library, loaded.root, { params: cook.params, choose: cook.choose });
  return { exp, library: loaded.library, timeline: cook.timeline };
}

export function registerCookBatches(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  const middleware = requireHousehold(db);
  app.openapi({ ...getCookBatches, middleware }, async (c) => {
    const cook = await load(db, c.var.householdId, c.req.valid("param").id);
    if (!cook) return problem(c, "not-found");
    c.header("Cache-Control", "no-store");
    return c.json(cookBatches(cook.exp, cook.library, cook.timeline), 200);
  });
  app.openapi({ ...saveCookBatches, middleware }, async (c) => {
    const { householdId } = c.var;
    const { id } = c.req.valid("param");
    const { expected, operations } = c.req.valid("json");
    const cook = await load(db, householdId, id);
    if (!cook) return problem(c, "not-found");
    if ((savedBatchSelections(cook.timeline)?.revision ?? null) !== expected) return problem(c, "conflict");
    const next = { revision: randomUUID(), operations };
    const view = cookBatches(cook.exp, cook.library, cook.timeline, next);
    if (!offeredSelections(view, operations)) return invalidField(c, "operations");

    // Check the revision again in the write. Preserve the schedule and all other private metadata.
    const [saved] = await withNamespace(db, householdId, (tx) =>
      tx
        .update(cooks)
        .set({ timeline: sql`jsonb_set(${cooks.timeline}, '{batchBindings}', ${JSON.stringify(next)}::jsonb)` })
        .where(
          and(
            match(householdId, id),
            sql`${cooks.timeline} #>> '{batchBindings,revision}' IS NOT DISTINCT FROM ${expected}::text`,
          ),
        )
        .returning({ id: cooks.id }),
    );
    if (!saved) return problem(c, "conflict");
    c.header("Cache-Control", "no-store");
    return c.json(view, 200);
  });
}
