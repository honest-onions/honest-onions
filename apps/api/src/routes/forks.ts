import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { LineageRecord, Ref } from "@honestonions/recipe-schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { previewFork } from "../fork-preview.ts";
import { createFork, getForkLineage } from "../forks.ts";
import { problem, problemResponses, toValidationErrors } from "../problems.ts";
import { householdOf, jsonOf } from "../request.ts";
import { RecipeVersionSchema } from "./library.ts";

// Pending conversions are temporary refs. Recording either end of a fork would prevent draft deletion.
const forkName = Ref.shape.name.refine((name) => !name.startsWith("draft/"));

export const ForkBodySchema = z
  .object({
    upstream: forkName,
    expected: Ref.shape.target,
    fork: forkName,
  })
  .strict()
  .openapi("ForkBody", {
    description: "The upstream ref, its expected Version, and the unused destination ref.",
  });

export const ForkLineageSchema = z
  .object({
    base: Ref.shape.target,
    upstream: Ref,
    fork: Ref,
  })
  .openapi("ForkLineage", {
    description: "The common base at creation and the current upstream and fork heads.",
  });

const ForkQuery = z.object({ fork: Ref.shape.name }).strict();

export const createForkRoute = createRoute({
  method: "post",
  path: "/api/v1/forks",
  operationId: "createFork",
  tags: ["library"],
  summary: "Fork a recipe at its current Version",
  description: "Creates a new ref in the same household. A moved upstream or an occupied destination is a conflict.",
  request: {
    body: { required: true, content: { "application/json": { schema: ForkBodySchema } } },
  },
  responses: {
    201: {
      description: "The new fork and its origin.",
      content: { "application/json": { schema: ForkLineageSchema } },
    },
    ...problemResponses,
  },
});

export const getForkLineageRoute = createRoute({
  method: "get",
  path: "/api/v1/forks/lineage",
  operationId: "getForkLineage",
  tags: ["library"],
  summary: "Read a fork's origin and current heads",
  description: "Returns the original base and both current refs so their Versions can be compared independently.",
  request: { query: ForkQuery },
  responses: {
    200: {
      description: "The fork's recorded base and current heads.",
      content: { "application/json": { schema: ForkLineageSchema } },
    },
    ...problemResponses,
  },
});

const PreviewQuery = z.strictObject({
  fork: forkName,
  expected: Ref.shape.target,
  upstream: forkName,
  expectedUpstream: Ref.shape.target,
  base: Ref.shape.target,
});

export const ForkPreviewSchema = z
  .object({
    review: z
      .object({
        base: RecipeVersionSchema,
        local: RecipeVersionSchema,
        upstream: RecipeVersionSchema,
        lineage: z.object({ ours: z.array(LineageRecord), theirs: z.array(LineageRecord) }),
        descendants: z.array(z.object({ newer: Ref.shape.target, older: Ref.shape.target })),
        compatibility: z.object({
          compatibility: z.enum(["compatible", "breaking"]),
          reasons: z.array(z.object({ part: z.string(), at: z.string(), reason: z.string() })),
        }),
        uses: z.array(
          z.object({
            path: z.string(),
            parentId: Ref.shape.target,
            product: z.string(),
            oldPort: z.string().optional(),
            newPort: z.string().optional(),
          }),
        ),
      })
      .nullable(),
  })
  .openapi("ForkPreview", {
    description:
      "The nearest common Version, heads and Lock comparisons, or a null review if the fork already includes this upstream Version.",
  });

const getForkPreviewRoute = createRoute({
  method: "get",
  path: "/api/v1/forks/preview",
  operationId: "getForkPreview",
  tags: ["library"],
  summary: "Compare a fork with its recorded upstream",
  request: { query: PreviewQuery },
  responses: {
    200: { description: "A read-only comparison.", content: { "application/json": { schema: ForkPreviewSchema } } },
    ...problemResponses,
  },
});

/** Registers the household's fork creation and lineage operations. */
export function registerForks(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openAPIRegistry.registerPath(createForkRoute);
  app.openAPIRegistry.registerPath(getForkLineageRoute);
  app.openAPIRegistry.registerPath(getForkPreviewRoute);

  app.post("/api/v1/forks", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const json = await jsonOf(c);
    if (json instanceof Response) return json;

    const parsed = ForkBodySchema.safeParse(json.body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });

    const result = await createFork(db, householdId, parsed.data);
    if (!result.ok) {
      if (result.reason === "not-found") return problem(c, "not-found");
      if (result.reason === "conflict") return problem(c, "conflict");
      return problem(c, "internal-error");
    }

    return c.json(result.lineage, 201);
  });

  app.get("/api/v1/forks/lineage", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const parsed = ForkQuery.safeParse(c.req.query());
    if (!parsed.success || c.req.queries().fork?.length !== 1)
      return problem(c, "validation-failed", {
        errors: [{ pointer: "/query/fork", code: "custom" }],
      });

    const lineage = await getForkLineage(db, householdId, parsed.data.fork);
    if (lineage === undefined) return problem(c, "not-found");
    return c.json(lineage);
  });

  app.get("/api/v1/forks/preview", async (c) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const parsed = PreviewQuery.safeParse(c.req.query());
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("query", parsed.error) });
    for (const key of Object.keys(parsed.data)) {
      if (c.req.queries(key)?.length !== 1)
        return problem(c, "validation-failed", { errors: [{ pointer: "/query/" + key, code: "custom" }] });
    }

    const { fork, expected, upstream, expectedUpstream, base } = parsed.data;
    const origin = await getForkLineage(db, householdId, fork);
    if (!origin) return problem(c, "not-found");
    if (
      origin.base !== base ||
      origin.fork.target !== expected ||
      origin.upstream.name !== upstream ||
      origin.upstream.target !== expectedUpstream
    )
      return problem(c, "conflict");

    const review = await previewFork(db, householdId, origin);
    if (review === undefined) return problem(c, "conflict");
    const current = await getForkLineage(db, householdId, fork);
    if (!current || current.fork.seq !== origin.fork.seq || current.upstream.seq !== origin.upstream.seq)
      return problem(c, "conflict");
    return c.json({ review });
  });
}
