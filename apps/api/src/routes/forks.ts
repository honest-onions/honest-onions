import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { Ref } from "@honestonions/recipe-schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { createFork, getForkLineage } from "../forks.ts";
import { problem, problemResponses, toValidationErrors } from "../problems.ts";
import { householdOf, jsonOf } from "../request.ts";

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

/** Registers the household's fork creation and lineage operations. */
export function registerForks(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openAPIRegistry.registerPath(createForkRoute);
  app.openAPIRegistry.registerPath(getForkLineageRoute);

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
}
