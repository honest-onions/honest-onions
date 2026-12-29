// The object sync protocol (docs/sync-protocol.md), scoped to the caller's household.
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { syncScopeSchema } from "@honestonions/household-sync/grocery";
import { Ref } from "@honestonions/recipe-schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context } from "hono";
import { holdSession } from "../auth.ts";
import type { AppEnv } from "../context.ts";
import { commitVersions } from "../commit.ts";
import { problem, problemResponses, toValidationErrors } from "../problems.ts";
import { fetchObjects, storeObjects, SYNC_BATCH } from "../sync.ts";
import { householdOf, jsonOf, type RouteResult } from "../request.ts";
import { membershipOf } from "./household.ts";

/** The most ids a fetch's `want` or `have`, or refs a push, may list. */
const MAX_IDS = 10_000;

const ContentId = Ref.shape.target;
const SyncScope = syncScopeSchema().openapi("SyncScope", {
  description: "Include the original user ID and household UUID on every cached fetch page. A mismatch returns 404.",
});

export const SyncFetchBodySchema = z
  .strictObject({
    scope: SyncScope.optional(),
    want: z
      .array(ContentId)
      .max(MAX_IDS)
      .optional()
      .openapi({ description: "The objects to reach from; every ref's target when omitted." }),
    have: z
      .array(ContentId)
      .max(MAX_IDS)
      .openapi({ description: "Objects the client holds, along with everything they need." }),
  })
  .openapi("SyncFetchBody", { description: "What the client wants and what it has." });

export const SyncRefSchema = z
  .object({ name: z.string(), target: z.string(), seq: z.number().int() })
  .openapi("SyncRef", { description: "A ref, its target, and its display counter." });

export const SyncFetchedSchema = z
  .object({
    refs: z.array(SyncRefSchema),
    objects: z.array(z.object({ id: z.string(), body: z.record(z.string(), z.unknown()) })),
    more: z.boolean().openapi({
      description:
        "Store the batch and fetch again with the tips of stored history in `have`. Omit parents and locked ids reachable from those tips.",
    }),
  })
  .openapi("SyncFetched", { description: "Every ref, and a batch of objects the client lacks." });

export const SyncPushBodySchema = z
  .strictObject({
    objects: z
      .array(z.strictObject({ id: ContentId, body: z.record(z.string(), z.unknown()) }))
      .max(SYNC_BATCH)
      .openapi({ description: "Versions to store, each under its content id." }),
    refs: z
      .array(
        z.strictObject({
          name: Ref.shape.name,
          expected: ContentId.nullable().openapi({ description: "The target now; null to create the ref." }),
          target: ContentId,
        }),
      )
      .max(SYNC_BATCH)
      .openapi({ description: "Compare-and-swap ref moves, tried in order after the objects are stored." }),
  })
  .openapi("SyncPushBody", { description: "Objects to store and refs to move." });

export const SyncPushedSchema = z
  .object({
    refs: z.array(
      z.object({
        name: z.string(),
        status: z.enum(["moved", "conflict", "missing-object"]),
        seq: z.number().int().optional().openapi({ description: "The ref's new seq, when it moved." }),
        current: z
          .string()
          .nullable()
          .optional()
          .openapi({ description: "The ref's target, on a conflict; null when there's no such ref." }),
      }),
    ),
  })
  .openapi("SyncPushed", { description: "What happened to each ref move, in the request's order." });

export const syncScope = createRoute({
  method: "get",
  path: "/api/v1/sync/scope",
  operationId: "syncScope",
  tags: ["sync"],
  summary: "Verify the account and household for a device cache",
  description: "Read both IDs from the signed-in session and current membership. Never cache this response.",
  responses: {
    200: {
      description: "The current scope.",
      headers: { "Cache-Control": { required: true, schema: { type: "string", enum: ["no-store"] } } },
      content: { "application/json": { schema: SyncScope } },
    },
    ...problemResponses,
  },
});

export const syncFetch = createRoute({
  method: "post",
  path: "/api/v1/sync/fetch",
  operationId: "syncFetch",
  tags: ["sync"],
  summary: "Fetch refs and missing objects",
  description: `Every ref, and up to ${SYNC_BATCH} objects reachable from \`want\` but not from \`have\`, dependencies first.`,
  request: { body: { required: true, content: { "application/json": { schema: SyncFetchBodySchema } } } },
  responses: {
    200: { description: "The refs and a batch.", content: { "application/json": { schema: SyncFetchedSchema } } },
    ...problemResponses,
  },
});

export const syncPush = createRoute({
  method: "post",
  path: "/api/v1/sync/push",
  operationId: "syncPush",
  tags: ["sync"],
  summary: "Push objects and move refs",
  description: "Stores every object or none, then moves each ref by compare-and-swap on its own.",
  request: { body: { required: true, content: { "application/json": { schema: SyncPushBodySchema } } } },
  responses: {
    200: {
      description: "What happened to each ref move.",
      content: { "application/json": { schema: SyncPushedSchema } },
    },
    ...problemResponses,
  },
});

/** The request's JSON body as `schema` reads it, or the problem response that answers instead. */
async function bodyOf<T>(c: Context<AppEnv>, schema: z.ZodType<T>) {
  const json = await jsonOf(c);
  if (json instanceof Response) return json;
  const { body } = json;
  const parsed = schema.safeParse(body);
  if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });
  return { data: parsed.data };
}

/** Register the sync routes. */
export function registerSync(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openapi(syncScope, (c) => {
    const { user, sessionId } = c.var.ctx;
    if (!user || !sessionId) return problem(c, "unauthorized");
    return db.transaction(async (tx) => {
      // A sign-out can commit while a household move or removal holds the membership row.
      const membership = await membershipOf(tx, user.id, { waitForChanges: true });
      if (!membership) return problem(c, "not-found");
      if (!(await holdSession(tx, user.id, sessionId))) return problem(c, "unauthorized");
      return c.json({ account: user.id, household: membership.householdId }, 200);
    });
  });

  app.openAPIRegistry.registerPath(syncFetch);
  app.openAPIRegistry.registerPath(syncPush);

  app.post(syncFetch.getRoutingPath(), async (c): RouteResult<typeof syncFetch> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const body = await bodyOf(c, SyncFetchBodySchema);
    if (body instanceof Response) return body;
    // The session selects the namespace. A device can only narrow the request.
    const { scope } = body.data;
    if (scope && (scope.account !== c.var.ctx.user?.id || scope.household !== householdId)) {
      return problem(c, "not-found");
    }
    const page = await fetchObjects(db, householdId, body.data, scope?.account);
    return page ? c.json(page, 200) : problem(c, "not-found");
  });

  app.post(syncPush.getRoutingPath(), async (c): RouteResult<typeof syncPush> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const body = await bodyOf(c, SyncPushBodySchema);
    if (body instanceof Response) return body;

    const refused = await storeObjects(db, householdId, body.data.objects);
    if (refused.length > 0) {
      const errors = refused.map(({ path, code }) => ({ pointer: `/body/objects/${path.join("/")}`, code }));
      return problem(c, "validation-failed", { errors });
    }
    const refs: z.infer<typeof SyncPushedSchema>["refs"] = [];
    for (const move of body.data.refs) {
      // One commit per move: the protocol moves each ref on its own (docs/sync-protocol.md).
      const moved = await commitVersions(db, householdId, { moves: [move] });
      if (moved.ok) refs.push({ name: move.name, status: "moved", seq: moved.seqs[0] });
      else if (moved.reason === "conflict") refs.push({ name: move.name, status: "conflict", current: moved.current });
      else if (moved.reason === "missing-object") refs.push({ name: move.name, status: "missing-object" });
      else throw new Error("a commit without Versions can't be invalid");
    }
    return c.json({ refs }, 200);
  });
}
