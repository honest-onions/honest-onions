// The draft routes: a household reads the draft Version a conversion left on `draft/<ref>` beside the source
// text it converts, and rejects it. Accepting needs no route of its own: the client saves the draft with
// `POST /api/v1/recipes/{ref}/versions`. Every read and write runs inside `withNamespace`, so a household sees
// only its own refs, Versions, and sources.
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { schema, withNamespace } from "@honestonions/db";
import { Ref, type Version } from "@honestonions/recipe-schema";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { SourceBody } from "../conversion.ts";
import { getRef, getVersion } from "../objects.ts";
import { problem, problemResponses } from "../problems.ts";
import { householdOf, requireHousehold, type RouteResult } from "../request.ts";
import { RecipeVersionSchema } from "./library.ts";

export const RecipeDraftSchema = z
  .object({
    ref: z.string().openapi({ description: "The recipe the draft waits on." }),
    target: z.string().openapi({ description: "The recipe's head id, which the draft's first parent is." }),
    draft: z.string().openapi({ description: "The draft Version's id." }),
    version: RecipeVersionSchema,
    source: z.object({
      id: z.string().openapi({ description: "The household's source row for the recipe, `src-…`." }),
      url: z.string().nullable().openapi({ description: "The URL the source came from, when it states one." }),
      ingredients: z.array(z.string()).openapi({ description: "The source's ingredient lines as written." }),
      directions: z.array(z.string()).openapi({ description: "The source's directions as written." }),
    }),
  })
  .openapi("RecipeDraft", { description: "The draft Version waiting for review, and the source text it converts." });

// The ref rule comes from the schema, so an invalid name is refused with a pointer to `/path/ref`.
const RefParams = z.object({ ref: Ref.shape.name });

export const getRecipeDraft = createRoute({
  method: "get",
  path: "/api/v1/recipes/{ref}/draft",
  operationId: "getRecipeDraft",
  tags: ["library"],
  summary: "The draft awaiting review",
  description: "The draft Version waiting on `draft/<ref>` for the recipe's head, and the source text it converts.",
  request: { params: RefParams },
  responses: {
    200: {
      description: "The pending draft and the source text it converts.",
      content: { "application/json": { schema: RecipeDraftSchema } },
    },
    ...problemResponses,
  },
});

const RejectQuery = z.strictObject({
  expected: Ref.shape.target.optional().openapi({ description: "The draft Version id returned when review began." }),
});

export const rejectRecipeDraft = createRoute({
  method: "delete",
  path: "/api/v1/recipes/{ref}/draft",
  operationId: "rejectRecipeDraft",
  tags: ["library"],
  summary: "Reject the draft awaiting review",
  description:
    "Removes the pending draft ref, leaving the recipe head and stored Version intact. With `expected`, a different pending draft returns 409 and stays available.",
  request: { params: RefParams, query: RejectQuery },
  responses: { 204: { description: "The draft was rejected." }, ...problemResponses },
});

/** A pending draft: the recipe ref, the head it waits on, the draft Version's id, and that Version. */
interface PendingDraft {
  ref: string;
  target: string;
  draft: string;
  version: Version;
}

/** The draft waiting on `name`, or `undefined` when the household holds none or the recipe has moved past it. */
async function pendingDraftOf(
  db: NodePgDatabase,
  namespaceId: string,
  name: string,
): Promise<PendingDraft | undefined> {
  const ref = await getRef(db, namespaceId, name);
  const draftRef = ref === undefined ? undefined : await getRef(db, namespaceId, `draft/${name}`);
  if (ref === undefined || draftRef === undefined) return undefined;
  const version = await getVersion(db, namespaceId, draftRef.target);
  // A draft is pending only while it was made from the head the recipe still has.
  if (version === undefined || version.parents[0] !== ref.target) return undefined;
  return { ref: ref.name, target: ref.target, draft: draftRef.target, version };
}

/** The household's source text for `name` as a reviewer reads it, or `undefined` when it holds no row. */
async function reviewSourceOf(
  db: NodePgDatabase,
  namespaceId: string,
  name: string,
): Promise<{ id: string; url: string | null; ingredients: string[]; directions: string[] } | undefined> {
  const rows = await withNamespace(db, namespaceId, (tx) =>
    tx
      .select({ id: schema.sources.id, body: schema.sources.body })
      .from(schema.sources)
      .where(and(eq(schema.sources.namespaceId, namespaceId), eq(schema.sources.ref, name)))
      .limit(1),
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  const body = SourceBody.parse(row.body);
  return {
    id: row.id,
    url: body.source.url ?? null,
    ingredients: [...body.ingredients],
    directions: [...body.directions],
  };
}

/** Register the drafts routes. */
export function registerDrafts(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openapi({ ...getRecipeDraft, middleware: requireHousehold(db) }, async (c) => {
    const { householdId } = c.var;
    const pending = await pendingDraftOf(db, householdId, c.req.valid("param").ref);
    if (pending === undefined) return problem(c, "not-found");
    const source = await reviewSourceOf(db, householdId, pending.ref);
    if (source === undefined) return problem(c, "not-found");
    return c.json(
      {
        ref: pending.ref,
        target: pending.target,
        draft: pending.draft,
        version: pending.version,
        source,
      },
      200,
    );
  });

  app.openapi(rejectRecipeDraft, async (c): RouteResult<typeof rejectRecipeDraft> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const { expected } = c.req.valid("query");
    const pending = await pendingDraftOf(db, householdId, c.req.valid("param").ref);
    if (pending === undefined) return problem(c, "not-found");
    if (expected !== undefined && expected !== pending.draft) return problem(c, "conflict");
    // A conversion may also replace the draft between this request's read and the delete.
    const deleted = await withNamespace(db, householdId, (tx) =>
      tx
        .delete(schema.refs)
        .where(
          and(
            eq(schema.refs.namespaceId, householdId),
            eq(schema.refs.name, `draft/${pending.ref}`),
            eq(schema.refs.target, pending.draft),
          ),
        )
        .returning({ name: schema.refs.name }),
    );
    if (deleted.length === 0) return problem(c, expected === undefined ? "not-found" : "conflict");
    return c.body(null, 204);
  });
}
