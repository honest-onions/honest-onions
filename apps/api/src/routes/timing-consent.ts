import { createHash } from "node:crypto";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { problem, problemResponses, type ProblemContext } from "../problems.ts";
import { requireHousehold } from "../request.ts";
import { getTimingConsent, setTimingConsent, TimingConsentChange } from "../timing-consent.ts";

export const TimingBinding = z
  .string()
  .regex(/^[a-f0-9]{64}$/u)
  .openapi({
    description: "Opaque check for the signed-in session, account and household that loaded this choice.",
  });

// A changed cookie in another tab must not redirect a write. This is a
// precondition only. The session and membership supply all authority.
export function timingActor(c: ProblemContext, householdId: string) {
  const { user, sessionId } = c.var.ctx;
  if (!user || !sessionId) return undefined;
  const binding = createHash("sha256")
    .update(JSON.stringify(["timing", sessionId, user.id, householdId]))
    .digest("hex");
  return { userId: user.id, householdId, sessionId, binding };
}

const Setting = z.object({ enabled: z.boolean(), revision: z.uuid() }).openapi("TimingSetting");
const Consent = z
  .object({
    accountId: z.string(),
    householdId: z.uuid(),
    binding: TimingBinding,
    household: Setting,
    personal: z.union([Setting, z.null()]).openapi({
      description: "Only this member's choice. Null while the household is off.",
    }),
  })
  .openapi("TimingConsent");
const Change = TimingConsentChange.extend({ binding: TimingBinding }).openapi("ChangeTimingConsent");

const readConsent = createRoute({
  method: "get",
  path: "/api/v1/household/timing-consent",
  operationId: "getTimingConsent",
  tags: ["household"],
  summary: "Read household permission and your own private timing choice",
  description:
    "Both choices start off. Check the account and household against the open view before using the binding.",
  responses: {
    200: { description: "The current caller's settings.", content: { "application/json": { schema: Consent } } },
    ...problemResponses,
  },
});

const changeConsent = createRoute({
  method: "put",
  path: "/api/v1/household/timing-consent",
  operationId: "setTimingConsent",
  tags: ["household"],
  summary: "Change household permission as an owner, or your own opt-in",
  description:
    "Send the binding and the selected scope's revision. A stale choice or session returns 409. Withdrawal erases the associated timing links and keeps Cook history. Household withdrawal also clears each personal choice.",
  request: { body: { required: true, content: { "application/json": { schema: Change } } } },
  responses: {
    200: {
      description: "The saved revision.",
      content: { "application/json": { schema: z.object({ revision: z.uuid() }) } },
    },
    ...problemResponses,
  },
});

export function registerTimingConsent(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  const middleware = requireHousehold(db);
  app.openapi({ ...readConsent, middleware }, async (c) => {
    const actor = timingActor(c, c.var.householdId);
    if (!actor) return problem(c, "unauthorized");
    const settings = await getTimingConsent(db, actor);
    if (!settings) return problem(c, "not-found");
    c.header("Cache-Control", "private, no-store");
    return c.json(
      {
        accountId: actor.userId,
        householdId: actor.householdId,
        binding: actor.binding,
        household: settings.household,
        personal: settings.personal,
      },
      200,
    );
  });

  app.openapi({ ...changeConsent, middleware }, async (c) => {
    const actor = timingActor(c, c.var.householdId);
    if (!actor) return problem(c, "unauthorized");
    const { binding, ...change } = c.req.valid("json");
    if (binding !== actor.binding) return problem(c, "conflict");
    const saved = await setTimingConsent(db, actor, change);
    if (!saved) return problem(c, "not-found");
    if (!saved.ok) return problem(c, saved.reason === "invalid" ? "validation-failed" : saved.reason);
    c.header("Cache-Control", "private, no-store");
    return c.json({ revision: saved.revision }, 200);
  });
}
