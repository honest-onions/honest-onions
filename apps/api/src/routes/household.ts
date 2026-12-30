// A household and its invites, as the caller sees them. The caller's `member` row names its household, the
// way `session` names its user, and every household read runs inside `withNamespace`.
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { schema, withNamespace, type Transaction } from "@honestonions/db";
import { withHouseholdSync, type LockedClock } from "@honestonions/household-sync";
import { EquipmentSnapshot, EquipmentType } from "@honestonions/recipe-schema";
import { and, asc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { createInvite, holdSession } from "../auth.ts";
import type { AppEnv } from "../context.ts";
import { loadKitchenProfile, saveKitchenProfile } from "../kitchen.ts";
import { kitchenTemplate, registry } from "../references.ts";
import { problem, problemResponses } from "../problems.ts";

/** An invite expires a week after it is made. */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export const MemberRoleSchema = z.enum(["owner", "cook"]).openapi("MemberRole", {
  description: "What a member may do: an owner invites, a cook does not.",
});

export const MemberSchema = z
  .object({ userId: z.string(), name: z.string(), email: z.string(), role: MemberRoleSchema })
  .openapi("Member", { description: "One person in a household." });

export const HouseholdSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    role: MemberRoleSchema,
    members: z.array(MemberSchema),
  })
  .openapi("Household", { description: "A household, its members by email, and the caller's role." });

export const HouseholdInviteSchema = z
  .object({ token: z.string(), expiresAt: z.string() })
  .openapi("HouseholdInvite", { description: "A single-use sign-up invite that joins the household as a cook." });

export const getHousehold = createRoute({
  method: "get",
  path: "/api/v1/household",
  operationId: "getHousehold",
  tags: ["household"],
  summary: "The caller's household",
  description: "The household the caller belongs to, its members ordered by email, and the caller's role.",
  responses: {
    200: { description: "The household.", content: { "application/json": { schema: HouseholdSchema } } },
    ...problemResponses,
  },
});

export const createHouseholdInvite = createRoute({
  method: "post",
  path: "/api/v1/household/invites",
  operationId: "createHouseholdInvite",
  tags: ["household"],
  summary: "Invite a cook",
  description: "An owner's single-use invite; the person who uses it joins the household as a cook.",
  responses: {
    201: {
      description: "The new invite and when it expires.",
      content: { "application/json": { schema: HouseholdInviteSchema } },
    },
    ...problemResponses,
  },
});

const Snapshot = EquipmentSnapshot.meta({ id: "KitchenSnapshot" });
const Kitchen = z
  .object({
    revision: z.uuid().nullable(),
    snapshot: Snapshot,
    types: z.array(EquipmentType),
  })
  .openapi("HouseholdKitchen");
const Confirmation = z.strictObject({ expected: z.uuid().nullable(), snapshot: Snapshot }).openapi("ConfirmKitchen");

const getKitchen = createRoute({
  method: "get",
  path: "/api/v1/household/kitchen",
  operationId: "getKitchen",
  tags: ["household"],
  summary: "Edit the household kitchen",
  description: "The editable inventory and equipment registry. A null revision means the default template is in use.",
  responses: {
    200: { description: "The household kitchen.", content: { "application/json": { schema: Kitchen } } },
    ...problemResponses,
  },
});

const confirmKitchen = createRoute({
  method: "put",
  path: "/api/v1/household/kitchen",
  operationId: "confirmKitchen",
  tags: ["household"],
  summary: "Confirm the household kitchen for new Cooks",
  description: "Send the revision loaded with the inventory, or null for the first save. A stale edit returns 409.",
  request: { body: { required: true, content: { "application/json": { schema: Confirmation } } } },
  responses: {
    200: {
      description: "The new revision.",
      content: { "application/json": { schema: z.object({ revision: z.uuid() }) } },
    },
    ...problemResponses,
  },
});

/** The caller's household and role, or `undefined` when they are in no household. */
export async function membershipOf(db: NodePgDatabase, userId: string, options?: { waitForChanges: boolean }) {
  const query = db
    .select({ householdId: schema.member.householdId, role: schema.member.role })
    .from(schema.member)
    .where(eq(schema.member.userId, userId))
    .limit(1);
  const [membership] = await (options?.waitForChanges ? query.for("share") : query);
  return membership;
}

class MembershipChanged extends Error {}

/** Bind a request to the household it was prepared for. Return undefined if membership changed. */
export async function withMemberSync<T>(
  db: NodePgDatabase,
  userId: string,
  householdId: string,
  work: (tx: Transaction, locked: LockedClock) => Promise<T>,
  sessionId?: string,
) {
  if ((await membershipOf(db, userId))?.householdId !== householdId) return undefined;
  try {
    return await withHouseholdSync(db, householdId, async (tx, locked) => {
      // Membership could have changed while the request waited for the clock.
      // Retain the current membership through commit or roll the entire transaction back.
      const { member } = schema;
      const [held] = await tx
        .select({ userId: member.userId })
        .from(member)
        .where(and(eq(member.userId, userId), eq(member.householdId, householdId)))
        .for("share");
      if (!held || (sessionId !== undefined && !(await holdSession(tx, userId, sessionId))))
        throw new MembershipChanged();
      return work(tx, locked);
    });
  } catch (error) {
    if (error instanceof MembershipChanged) return undefined;
    throw error;
  }
}

/** Register the household routes. */
export function registerHousehold(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openapi(getHousehold, async (c) => {
    const user = c.var.ctx.user;
    if (user === undefined) return problem(c, "unauthorized");
    const membership = await membershipOf(db, user.id);
    if (membership === undefined) return problem(c, "not-found");
    const [home] = await withNamespace(db, membership.householdId, (tx) =>
      tx
        .select({ id: schema.household.namespaceId, name: schema.household.name })
        .from(schema.household)
        .where(eq(schema.household.namespaceId, membership.householdId))
        .limit(1),
    );
    if (home === undefined) return problem(c, "not-found");
    const members = await db
      .select({
        userId: schema.member.userId,
        name: schema.user.name,
        email: schema.user.email,
        role: schema.member.role,
      })
      .from(schema.member)
      .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
      .where(eq(schema.member.householdId, membership.householdId))
      .orderBy(asc(schema.user.email));
    return c.json({ id: home.id, name: home.name, role: membership.role, members }, 200);
  });

  app.openapi(getKitchen, async (c) => {
    const user = c.var.ctx.user;
    if (user === undefined) return problem(c, "unauthorized");
    const membership = await membershipOf(db, user.id);
    if (membership === undefined) return problem(c, "not-found");
    const profile = await loadKitchenProfile(db, membership.householdId);
    return c.json(
      {
        revision: profile?.revision ?? null,
        snapshot: profile?.snapshot ?? kitchenTemplate,
        types: [...registry.types.values()],
      },
      200,
    );
  });

  app.openapi(confirmKitchen, async (c) => {
    const user = c.var.ctx.user;
    if (user === undefined) return problem(c, "unauthorized");
    const membership = await membershipOf(db, user.id);
    if (membership === undefined) return problem(c, "not-found");
    const saved = await saveKitchenProfile(db, membership.householdId, c.req.valid("json"));
    if (saved.ok) return c.json({ revision: saved.revision }, 200);
    if (saved.reason === "conflict") return problem(c, "conflict");
    return problem(c, "validation-failed", { errors: [{ pointer: "/body/snapshot", code: "custom" }] });
  });

  app.openapi(createHouseholdInvite, async (c) => {
    const user = c.var.ctx.user;
    if (user === undefined) return problem(c, "unauthorized");
    const membership = await membershipOf(db, user.id);
    if (membership === undefined) return problem(c, "not-found");
    if (membership.role !== "owner") return problem(c, "forbidden");
    const expiresAt = new Date(Date.now() + WEEK_MS);
    const token = await createInvite(db, { expiresAt, householdId: membership.householdId, role: "cook" });
    return c.json({ token, expiresAt: expiresAt.toISOString() }, 201);
  });
}
