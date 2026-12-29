import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { schema, withNamespace } from "@honestonions/db";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { StoredCookInstant } from "../cook-time.ts";
import { containsInvalidJsonbText } from "../jsonb.ts";
import { getVersion } from "../objects.ts";
import { problem, problemResponses, toValidationErrors } from "../problems.ts";
import { householdOf, invalidField, jsonOf, type RouteResult } from "../request.ts";
import { recordCookEvent } from "../timing-consent.ts";
import { CookEventTypeSchema, eventNodes, StoredTimeline } from "./cooks.ts";
import { timingActor, TimingBinding } from "./timing-consent.ts";

export const CreatedCookEventSchema = z
  .object({
    id: z.string(),
    at: z.string().openapi({ description: "When the event was stored, as an ISO date-time." }),
  })
  .openapi("CreatedCookEvent", { description: "A recorded event's id and stored time." });

export const NewCookEventSchema = z
  .object({
    type: CookEventTypeSchema,
    timing: z.strictObject({ binding: TimingBinding, expected: z.uuid().nullable() }).optional().openapi({
      description:
        "Omit `timing` to record progress only. Otherwise send both `binding` and `expected` (422 if either is missing). The `binding` from getTimingConsent must match the current session, account and household (409 on mismatch). Set `expected` to your enabled personal revision. A null or stale revision records progress only.",
    }),
    node: z.string().optional().openapi({ description: "The task, or an L0 recipe's op, the event names." }),
    text: z
      .string()
      .refine((text) => !containsInvalidJsonbText(text))
      .optional()
      .openapi({ description: "A note's or a deviation's words." }),
    at: StoredCookInstant.optional().openapi({ description: "When it happened; now when absent." }),
  })
  .openapi("NewCookEvent", { description: "A Cook event to record." });

export const addCookEvent = createRoute({
  method: "post",
  path: "/api/v1/cooks/{id}/events",
  operationId: "addCookEvent",
  tags: ["cooks"],
  summary: "Record a Cook event",
  description: "Records a step starting or finishing, a timer, a note, or a deviation, at a time or now.",
  request: {
    params: z.object({ id: z.string() }),
    body: { required: true, content: { "application/json": { schema: NewCookEventSchema } } },
  },
  responses: {
    201: { description: "The recorded event.", content: { "application/json": { schema: CreatedCookEventSchema } } },
    ...problemResponses,
  },
});

/** The event types that name the step or timer they are about. */
const ON_A_NODE: ReadonlySet<string> = new Set(["step-start", "step-done", "timer-start", "timer-stop"]);

/** The event types that are words rather than a step or a timer. */
const WITH_TEXT: ReadonlySet<string> = new Set(["note", "deviation"]);

export function registerCookEvents(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openAPIRegistry.registerPath(addCookEvent);
  app.post(addCookEvent.getRoutingPath(), async (c): RouteResult<typeof addCookEvent> => {
    const householdId = await householdOf(c, db);
    if (typeof householdId !== "string") return householdId;

    const json = await jsonOf(c);
    if (json instanceof Response) return json;
    const { body } = json;
    const parsed = NewCookEventSchema.safeParse(body);
    if (!parsed.success) return problem(c, "validation-failed", { errors: toValidationErrors("json", parsed.error) });

    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return problem(c, "not-found");
    const actor = timingActor(c, householdId);
    if (!actor) return problem(c, "unauthorized");
    const event = parsed.data;
    if (event.timing && event.timing.binding !== actor.binding) return problem(c, "conflict");
    const [cook] = await withNamespace(db, householdId, (tx) =>
      tx
        .select({ version: schema.cooks.version, timeline: schema.cooks.timeline })
        .from(schema.cooks)
        .where(and(eq(schema.cooks.namespaceId, householdId), eq(schema.cooks.id, id)))
        .limit(1),
    );
    if (cook === undefined) return problem(c, "not-found");

    const version = await getVersion(db, householdId, cook.version);
    const nodes = eventNodes(StoredTimeline.parse(cook.timeline), version?.implementation);
    if (ON_A_NODE.has(event.type) && event.node === undefined) return invalidField(c, "node");
    if (event.node !== undefined && !nodes.has(event.node)) return invalidField(c, "node");
    if (WITH_TEXT.has(event.type) && (event.text === undefined || event.text.trim() === ""))
      return invalidField(c, "text");

    const saved = await recordCookEvent(
      db,
      actor,
      {
        cookId: id,
        type: event.type,
        node: event.node ?? null,
        text: event.text ?? null,
        at: event.at === undefined ? new Date() : new Date(event.at),
      },
      event.timing?.expected ?? null,
    );
    if (!saved) return problem(c, "not-found");
    return c.json({ id: saved.id, at: saved.at.toISOString() }, 201);
  });
}
