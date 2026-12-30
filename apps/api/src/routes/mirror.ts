import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { syncScopeSchema } from "@honestonions/household-sync/grocery";
import { LineageRecord, parseStrictJson, Ref } from "@honestonions/recipe-schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context } from "hono";
import type { AppEnv } from "../context.ts";
import { MirrorPreviewTooLarge } from "../mirror-preview.ts";
import {
  createMirrorRecord,
  InvalidMirrorFiles,
  listMirrorRecords,
  previewMirrorRecord,
  removeMirrorRecord,
} from "../mirror-selection.ts";
import { InvalidMirrorSelection, MirrorConflict } from "../mirror.ts";
import { StoredRef } from "../objects.ts";
import { problem, problemResponses, toValidationErrors } from "../problems.ts";
import { householdOf, invalidField, type RouteResult } from "../request.ts";

const MAX_FILES = 100;
const previewLimits = {
  maxCompetingLines: 2_000,
  maxListLength: 64,
  maxEntries: 4_096,
  maxHistoryVersions: 4_096,
  maxOwnerLength: 256,
};
const scope = syncScopeSchema().openapi("MirrorScope", {
  description:
    "Use the account and household from GET /api/v1/sync/scope when selecting the library. A mismatch returns 404.",
});
const id = z.uuidv4();
// Objects can load before Hono installs its Zod extensions. Native metadata works in either order.
const head = StoredRef.meta({ id: "MirrorHead" });
const file = z
  .strictObject({
    path: z.string().min(1),
    contents: z.string().min(1),
  })
  .openapi("MirrorFile", { description: "One exported path and the complete UTF-8 JSON document as text." });
const files = z.array(file).min(1).max(MAX_FILES);
const selection = z.strictObject({ scope, refs: z.array(head).min(1).max(MAX_FILES) }).openapi("MirrorSelection");
const page = z.strictObject({ scope, after: id.optional() }).openapi("MirrorPage");
const returned = z.strictObject({ scope, id, files }).openapi("MirrorEdits");
const forget = z.strictObject({ scope, id }).openapi("ForgetMirror");

const entity = z
  .object({
    type: z.string(),
    node: z.string().optional(),
    kind: z.string().optional(),
    port: z.string().optional(),
    edge: z.string().optional(),
    key: z.string().optional(),
    index: z.int().optional(),
  })
  .openapi("MirrorEntity");
const review = z
  .object({
    name: Ref.shape.name,
    status: z.enum(["unchanged", "proposed", "stale"]),
    baseId: Ref.shape.target,
    currentId: Ref.shape.target,
    proposedId: Ref.shape.target,
    diff: z.object({
      changes: z.array(
        z.object({
          change: z.enum(["added", "removed", "changed"]),
          entity,
          fields: z.record(z.string(), z.unknown()),
        }),
      ),
      order: z.array(
        z.object({
          list: z.object({
            list: z.enum(["nodes", "in", "produces"]),
            node: z.string().optional(),
            kind: z.string().optional(),
          }),
          from: z.array(entity),
          to: z.array(entity),
          reordered: z.boolean(),
        }),
      ),
      lineage: z.array(LineageRecord),
    }),
    conflicts: z.array(
      z.object({
        class: z.enum(["edit-edit", "edit-delete", "add-add", "order", "lock", "refactor", "dangling-ref", "invalid"]),
        entity: entity.optional(),
        field: z.string().optional(),
        base: z.unknown().optional(),
        ours: z.unknown().optional(),
        theirs: z.unknown().optional(),
        message: z.string().optional(),
      }),
    ),
  })
  .openapi("MirrorReview", {
    description:
      "Changes since export. In conflicts, ours is the current household head and theirs is the returned edit.",
  });

const exportRoute = createRoute({
  method: "post",
  path: "/api/v1/mirror/exports",
  operationId: "createMirrorExport",
  tags: ["mirror"],
  summary: "Export explicitly selected household heads and retain their counters",
  description:
    "Select one current ref per Implementation, including all required locked Versions. A missing or moved head returns 409.",
  request: { body: { required: true, content: { "application/json": { schema: selection } } } },
  responses: {
    201: {
      description: "A new household export id and one pretty-printed JSON file per selected Implementation.",
      content: { "application/json": { schema: z.object({ id, files }).openapi("MirrorExport") } },
    },
    ...problemResponses,
  },
});

const recordsRoute = createRoute({
  method: "post",
  path: "/api/v1/mirror/records",
  operationId: "listMirrorRecords",
  tags: ["mirror"],
  summary: "Find retained household exports by their original heads",
  request: { body: { required: true, content: { "application/json": { schema: page } } } },
  responses: {
    200: {
      description: "In id order. Send next as after until next is null.",
      content: {
        "application/json": {
          schema: z
            .object({
              records: z.array(z.object({ id, refs: z.array(head) })),
              next: id.nullable(),
            })
            .openapi("MirrorRecords"),
        },
      },
    },
    ...problemResponses,
  },
});

const reviewsSchema = z.object({ reviews: z.array(review) });
const previewRoute = createRoute({
  method: "post",
  path: "/api/v1/mirror/preview",
  operationId: "previewMirrorExport",
  tags: ["mirror"],
  summary: "Review returned files without saving Versions or moving refs",
  description:
    "Send any nonempty subset of the export. Preserve paths, versionId and parents. Edit only implementation and lock. " +
    `Count up to ${previewLimits.maxEntries} JSON scalars and empty collections across the returned Versions and their distinct exported and current Versions. ` +
    `Each list of produced ports, inputs, control edges or storage entries may contain up to ${previewLimits.maxListLength} entries. Node IDs and output port names may use up to ${previewLimits.maxOwnerLength} characters. ` +
    `The entire saved selection may reach up to ${previewLimits.maxHistoryVersions} distinct Versions through current heads, exported heads, parents and Locks. ` +
    `Competing string edits across stale files may total up to ${previewLimits.maxCompetingLines} lines across the base, current and returned values. Larger comparisons return 413.`,
  request: { body: { required: true, content: { "application/json": { schema: returned } } } },
  responses: {
    200: {
      description: "One review per submitted file in request order. Stale edits include any merge conflicts.",
      content: { "application/json": { schema: reviewsSchema } },
    },
    ...problemResponses,
  },
});

const forgetRoute = createRoute({
  method: "post",
  path: "/api/v1/mirror/forget",
  operationId: "forgetMirrorExport",
  tags: ["mirror"],
  summary: "Forget a single household export without changing recipes or local files",
  request: { body: { required: true, content: { "application/json": { schema: forget } } } },
  responses: {
    204: { description: "The household can no longer preview against this export." },
    ...problemResponses,
  },
});

export function registerMirror(app: OpenAPIHono<AppEnv>, db: NodePgDatabase, maxBytes: number): void {
  // Parse strictly before Zod so duplicate keys and rounded counters cannot change the selected scope or heads.
  async function read<T extends { scope: z.infer<typeof scope> }>(c: Context<AppEnv>, schema: z.ZodType<T>) {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    const type = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") return problem(c, "unsupported-media-type");
    let body: unknown;
    try {
      const bytes = await c.req.raw.bytes();
      if (bytes.length > maxBytes) return problem(c, "payload-too-large");
      body = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return problem(c, "malformed-request");
    }
    // Refuse oversized arrays before Zod allocates diagnostics for every invalid element.
    if (typeof body === "object" && body !== null) {
      if ("refs" in body && Array.isArray(body.refs) && body.refs.length > MAX_FILES) return invalidField(c, "refs");
      if ("files" in body && Array.isArray(body.files) && body.files.length > MAX_FILES)
        return invalidField(c, "files");
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });
    const { user, sessionId } = c.var.ctx;
    if (!user || !sessionId) return problem(c, "unauthorized");
    if (user.id !== parsed.data.scope.account || householdId !== parsed.data.scope.household)
      return problem(c, "not-found");
    return { actor: { userId: user.id, householdId, sessionId }, data: parsed.data };
  }

  app.openAPIRegistry.registerPath(exportRoute);
  app.post(exportRoute.getRoutingPath(), async (c): RouteResult<typeof exportRoute> => {
    const input = await read(c, selection);
    if (input instanceof Response) return input;
    try {
      const result = await createMirrorRecord(db, input.actor, input.data.refs);
      return result ? c.json(result, 201) : problem(c, "not-found");
    } catch (error) {
      if (error instanceof InvalidMirrorSelection) return invalidField(c, "refs");
      if (error instanceof MirrorConflict) return problem(c, "conflict");
      throw error;
    }
  });

  app.openAPIRegistry.registerPath(recordsRoute);
  app.post(recordsRoute.getRoutingPath(), async (c): RouteResult<typeof recordsRoute> => {
    const input = await read(c, page);
    if (input instanceof Response) return input;
    const result = await listMirrorRecords(db, input.actor, input.data.after);
    return result ? c.json(result, 200) : problem(c, "not-found");
  });

  app.openAPIRegistry.registerPath(previewRoute);
  app.post(previewRoute.getRoutingPath(), async (c): RouteResult<typeof previewRoute> => {
    const input = await read(c, returned);
    if (input instanceof Response) return input;
    try {
      const reviews = await previewMirrorRecord(db, input.actor, input.data.id, input.data.files, previewLimits);
      // Expose only the documented evidence, even if local review gains private metadata later.
      return reviews ? c.json(reviewsSchema.parse({ reviews }), 200) : problem(c, "not-found");
    } catch (error) {
      if (error instanceof MirrorPreviewTooLarge) return problem(c, "payload-too-large");
      if (error instanceof InvalidMirrorFiles) return invalidField(c, "files");
      if (error instanceof MirrorConflict) return problem(c, "conflict");
      throw error;
    }
  });

  app.openAPIRegistry.registerPath(forgetRoute);
  app.post(forgetRoute.getRoutingPath(), async (c): RouteResult<typeof forgetRoute> => {
    const input = await read(c, forget);
    if (input instanceof Response) return input;
    const removed = await removeMirrorRecord(db, input.actor, input.data.id);
    return removed ? c.body(null, 204) : problem(c, "not-found");
  });
}
