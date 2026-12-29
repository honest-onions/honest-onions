// Shared helpers for query parameters, JSON bodies and household membership.
import type { RouteConfig, RouteConfigToTypedResponse } from "@hono/zod-openapi";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context, MiddlewareHandler, TypedResponse } from "hono";
import type { AppEnv } from "./context.ts";
import { problem, type ProblemContext } from "./problems.ts";
import { membershipOf } from "./routes/household.ts";

// zod-openapi types a response without content as {}, while Hono gives c.body(null, 204) a null body.
type Empty204<T> = T extends TypedResponse<unknown, 204> ? TypedResponse<null, 204, "body"> : T;

/** Check responses against OpenAPI while leaving request parsing and error order to the handler. */
export type RouteResult<R extends RouteConfig> = Promise<Response & Empty204<RouteConfigToTypedResponse<R>>>;

/** Hono supplies repeated keys as arrays. Preserve req.query(key) semantics for scalar fields. */
export function firstQueryValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

/** A request's JSON body, or the problem response that answers instead of one. */
export async function jsonOf(c: Context<AppEnv>) {
  const type = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return problem(c, "unsupported-media-type");
  try {
    return { body: await c.req.json<unknown>() };
  } catch {
    return problem(c, "malformed-request");
  }
}

/** A 422 naming one body field, in the shape a Zod failure would have. */
export function invalidField(c: Context<AppEnv>, field: string) {
  return problem(c, "validation-failed", { errors: [{ pointer: `/body/${field}`, code: "custom" }] });
}

/** The caller's household id, or the problem response that answers instead. */
export async function householdOf(c: ProblemContext, db: NodePgDatabase) {
  const user = c.var.ctx.user;
  if (user === undefined) return problem(c, "unauthorized");
  const membership = await membershipOf(db, user.id);
  if (membership === undefined) return problem(c, "not-found");
  return membership.householdId;
}

/** Resolve membership before app.openapi validates the request, as in the manually parsed routes. */
export function requireHousehold(
  db: NodePgDatabase,
): MiddlewareHandler<AppEnv & { Variables: { householdId: string } }> {
  return async (c, next) => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;
    c.set("householdId", householdId);
    return next();
  };
}
