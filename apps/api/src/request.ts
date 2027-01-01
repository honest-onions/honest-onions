// Shared helpers for query parameters, JSON bodies and household membership.
import type { RouteConfig, RouteConfigToTypedResponse } from "@hono/zod-openapi";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Context, MiddlewareHandler, TypedResponse } from "hono";
import type { ZodType } from "zod";
import type { AppEnv } from "./context.ts";
import { problem, toValidationErrors, type ProblemContext } from "./problems.ts";
import { membershipOf } from "./routes/household.ts";

// zod-openapi types a response without content as {}, while Hono gives c.body(null, 204) a null body.
type Empty204<T> = T extends TypedResponse<unknown, 204> ? TypedResponse<null, 204, "body"> : T;

/** Check responses against OpenAPI while leaving request parsing and error order to the handler. */
export type RouteResult<R extends RouteConfig> = Promise<Response & Empty204<RouteConfigToTypedResponse<R>>>;

/** Hono supplies repeated keys as arrays. Preserve req.query(key) semantics for scalar fields. */
export function firstQueryValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

/** Media types are case insensitive. Parameters such as charset or boundary belong to the decoder. */
export function mediaTypeOf(c: Context<AppEnv>) {
  return c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
}

/** A request's JSON body, or the problem response that answers instead of one. */
export async function jsonOf(c: Context<AppEnv>) {
  if (mediaTypeOf(c) !== "application/json") return problem(c, "unsupported-media-type");
  try {
    return { body: await c.req.json<unknown>() };
  } catch {
    return problem(c, "malformed-request");
  }
}

/** Read a JSON object with its schema, or return the problem response at this point in the handler. */
export async function bodyOf<T extends Record<string, unknown>>(
  c: Context<AppEnv>,
  schema: ZodType<T>,
  invalidBeforeParse?: (body: unknown) => string | undefined,
) {
  const json = await jsonOf(c);
  if (json instanceof Response) return json;
  const field = invalidBeforeParse?.(json.body);
  if (field !== undefined) return invalidField(c, field);
  const parsed = schema.safeParse(json.body);
  if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });
  return parsed.data;
}

/** A 422 naming the body or one of its fields, in the shape a Zod failure would have. */
export function invalidField(c: ProblemContext, field?: string) {
  const pointer = field === undefined ? "/body" : `/body/${field}`;
  return problem(c, "validation-failed", { errors: [{ pointer, code: "custom" }] });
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
