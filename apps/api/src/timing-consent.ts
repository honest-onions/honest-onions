// Private timing settings and attribution. Ordinary Cook records never identify their recorder.
import { schema, withNamespace, type Transaction } from "@honestonions/db";
import { Version } from "@honestonions/recipe-schema";
import { and, eq, gte, inArray, isNotNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { holdSession } from "./auth.ts";
import { readCookInstant } from "./cook-time.ts";
import { CookTimelineSchema, eventNodes } from "./routes/cooks.ts";
import { TIMING_EVENT_TYPES, timingNodes } from "./timing-samples.ts";

const { household, member, householdTiming, memberTiming, cooks, objects, cookEvents, timingAttributions } = schema;

/** Supply the authenticated account and the household the request was prepared for. Never take an event author. */
interface Actor {
  readonly userId: string;
  readonly householdId: string;
  /** HTTP requests must still hold the session used to prepare the request. */
  readonly sessionId?: string;
}

interface Setting {
  readonly revision: string;
  readonly enabled: boolean;
}

interface Settings {
  readonly household: Setting;
  readonly personal: Setting | null;
}

// A household lock orders settings changes with event writes, including the
// very first opt-in. Keep the membership and current role through commit too.
function withTimingMember<T>(
  db: NodePgDatabase,
  { householdId, userId, sessionId }: Actor,
  lock: "share" | "no key update",
  work: (tx: Transaction, held: Pick<typeof member.$inferSelect, "userId" | "householdId" | "role">) => Promise<T>,
): Promise<T | undefined> {
  return withNamespace(db, householdId, async (tx) => {
    const [held] = await tx
      .select({ userId: member.userId, householdId: member.householdId, role: member.role })
      .from(member)
      .innerJoin(household, eq(member.householdId, household.namespaceId))
      .where(and(eq(member.householdId, householdId), eq(member.userId, userId)))
      .for(lock);
    if (!held) return undefined;
    // A sign-out can have committed while the request waited for the household.
    if (sessionId !== undefined && !(await holdSession(tx, userId, sessionId))) return undefined;
    return work(tx, held);
  });
}

export type TimingSession = Required<Actor>;

const grantSince = sql`greatest(${householdTiming.since}, ${memberTiming.since})`.mapWith(memberTiming.since);

/** Read under this session's current, uninterrupted pair of grants. Never initialize an off setting. */
export async function withPersonalTiming<T>(
  db: NodePgDatabase,
  actor: TimingSession,
  expected: string,
  read: (
    tx: Transaction,
    grant: { namespaceId: string; userId: string; revision: string; since: Date },
  ) => T | Promise<T>,
): Promise<T | undefined> {
  if (!actor.sessionId || !z.uuid().safeParse(actor.householdId).success || !z.uuid().safeParse(expected).success)
    return undefined;
  return withTimingMember(db, actor, "share", async (tx, { householdId: namespaceId, userId }) => {
    const [grant] = await tx
      .select({ revision: memberTiming.revision, since: grantSince })
      .from(memberTiming)
      .innerJoin(
        householdTiming,
        and(eq(householdTiming.namespaceId, namespaceId), eq(householdTiming.grantId, memberTiming.householdGrant)),
      )
      .where(
        and(
          eq(memberTiming.namespaceId, namespaceId),
          eq(memberTiming.userId, userId),
          eq(memberTiming.grantId, expected),
        ),
      );
    return grant ? read(tx, { namespaceId, userId, ...grant }) : undefined;
  });
}

async function settings(tx: Transaction, { householdId, userId }: Actor): Promise<Settings | undefined> {
  const [row] = await tx
    .select({
      household: { revision: householdTiming.revision, grant: householdTiming.grantId },
      personal: { revision: memberTiming.revision, grant: memberTiming.grantId },
    })
    .from(householdTiming)
    .leftJoin(memberTiming, and(eq(memberTiming.namespaceId, householdId), eq(memberTiming.userId, userId)))
    .where(eq(householdTiming.namespaceId, householdId));
  if (!row) return undefined;
  const setting = ({ revision, grant }: { revision: string; grant: string | null }) => ({
    revision,
    enabled: grant !== null,
  });
  return { household: setting(row.household), personal: row.personal && setting(row.personal) };
}

/**
 * Issue an off revision even for the first choice. A stale opt-in cannot
 * follow a departed member back or cross a household withdrawal and renewal.
 * A member can read only their own choice. Missing membership returns undefined.
 */
export function getTimingConsent(db: NodePgDatabase, actor: Actor): Promise<Settings | undefined> {
  return withTimingMember(db, actor, "no key update", async (tx, held) => {
    const { householdId: namespaceId, userId } = held;
    await tx.insert(householdTiming).values({ namespaceId }).onConflictDoNothing();
    const current = await settings(tx, held);
    if (!current?.household.enabled || current.personal) return current;
    const [created] = await tx
      .insert(memberTiming)
      .values({ namespaceId, userId, householdGrant: current.household.revision })
      .returning({ revision: memberTiming.revision });
    if (!created) throw new Error("member timing setting was not stored");
    return { household: current.household, personal: { revision: created.revision, enabled: false } };
  });
}

export const TimingConsentChange = z.strictObject({
  scope: z.enum(["household", "personal"]),
  expected: z.uuid(),
  enabled: z.boolean(),
});
type Result = { ok: true; revision: string } | { ok: false; reason: "invalid" | "forbidden" | "conflict" };

/**
 * Only an owner can change household permission. Replacing a grant deletes
 * its dependents in the same transaction. Household withdrawal conservatively
 * clears all personal choices too, so renewal requires fresh individual opt-in.
 */
export function setTimingConsent(db: NodePgDatabase, actor: Actor, change: unknown): Promise<Result | undefined> {
  return withTimingMember<Result>(db, actor, "no key update", async (tx, held) => {
    const { householdId: namespaceId, userId, role } = held;
    const parsed = TimingConsentChange.safeParse(change);
    if (!parsed.success) return { ok: false, reason: "invalid" };
    const { scope, expected, enabled } = parsed.data;
    if (scope === "household" && role !== "owner") return { ok: false, reason: "forbidden" };
    const current = await settings(tx, held);
    const previous = current?.[scope];
    if (!current || !previous || previous.revision !== expected) return { ok: false, reason: "conflict" };
    // Confirming an uninterrupted grant preserves its start. An explicit
    // opt-out always consumes its revision, even if another device saw off.
    if (enabled && previous.enabled) return { ok: true, revision: previous.revision };
    const since = enabled ? sql`clock_timestamp()` : null;
    if (scope === "household") {
      await tx.delete(householdTiming).where(eq(householdTiming.namespaceId, namespaceId));
      const [saved] = await tx
        .insert(householdTiming)
        .values({ namespaceId, since })
        .returning({ revision: householdTiming.revision });
      if (!saved) throw new Error("household timing setting was not stored");
      return { ok: true, revision: saved.revision };
    }
    await tx
      .delete(memberTiming)
      .where(and(eq(memberTiming.namespaceId, namespaceId), eq(memberTiming.userId, userId)));
    const [saved] = await tx
      .insert(memberTiming)
      .values({
        namespaceId,
        userId,
        householdGrant: current.household.revision,
        since,
      })
      .returning({ revision: memberTiming.revision });
    if (!saved) throw new Error("member timing setting was not stored");
    return { ok: true, revision: saved.revision };
  });
}

type NewEvent = Pick<typeof cookEvents.$inferSelect, "cookId" | "type" | "node" | "text"> & { at?: Date };

/**
 * Record one validated event, returning only its ordinary Cook fields.
 * The generated ID never comes from the caller. This is the sole point
 * that can attribute it, in the transaction that inserts it. A session
 * must supply its loaded personal revision. Passing null opts out of
 * attribution even if both grants are active.
 */
export function recordCookEvent(db: NodePgDatabase, actor: Actor, event: NewEvent, expectedGrant?: string | null) {
  const { cookId, type, node, text, at } = event;
  return withTimingMember(db, actor, "share", async (tx, { householdId: namespaceId, userId }) => {
    const [cook] = await tx
      .select({ timeline: cooks.timeline, body: objects.body })
      .from(cooks)
      .leftJoin(objects, and(eq(objects.namespaceId, namespaceId), eq(objects.id, cooks.version)))
      .where(and(eq(cooks.namespaceId, namespaceId), eq(cooks.id, cookId)));
    if (!cook) return undefined;
    const [saved] = await tx
      .insert(cookEvents)
      .values({ namespaceId, cookId, type, node, text, at: at ?? sql`now()` })
      .returning({ id: cookEvents.id, at: readCookInstant(cookEvents.at) });
    if (!saved) throw new Error("cook event was not stored");
    // Unbound clients record ordinary progress only. A stale revision
    // must never pick up a subsequent opt-in, even in the same session.
    if (expectedGrant === null || (actor.sessionId !== undefined && expectedGrant === undefined)) return saved;
    if (!node?.trim() || !TIMING_EVENT_TYPES.includes(type)) return saved;

    const timeline = CookTimelineSchema.safeParse(cook.timeline);
    if (!timeline.success) return saved;
    const nodes = eventNodes(timeline.data, Version.safeParse(cook.body).data?.implementation);
    if (!timingNodes(timeline.data, nodes).has(node)) return saved;

    // Compare the actual stored timestamps at PostgreSQL precision. now()
    // (created_at) can predate a grant if the transaction waited for it.
    // As in collectTimingSamples, a retry cannot hide earlier progress.
    const prior = alias(cookEvents, "prior");
    const earlier = tx
      .select({ id: prior.id })
      .from(prior)
      .where(
        and(
          eq(prior.namespaceId, namespaceId),
          eq(prior.cookId, cookId),
          eq(prior.node, node),
          inArray(prior.type, TIMING_EVENT_TYPES),
          or(lt(prior.at, grantSince), lt(prior.createdAt, grantSince)),
        ),
      );
    await tx.insert(timingAttributions).select(
      tx
        .select({
          namespaceId: cookEvents.namespaceId,
          eventId: cookEvents.id,
          memberGrant: memberTiming.revision,
        })
        .from(cookEvents)
        .innerJoin(memberTiming, and(eq(memberTiming.namespaceId, namespaceId), eq(memberTiming.userId, userId)))
        .innerJoin(
          householdTiming,
          and(eq(householdTiming.namespaceId, namespaceId), eq(householdTiming.grantId, memberTiming.householdGrant)),
        )
        .where(
          and(
            eq(cookEvents.namespaceId, namespaceId),
            eq(cookEvents.id, saved.id),
            isNotNull(memberTiming.grantId),
            expectedGrant === undefined ? undefined : eq(memberTiming.revision, expectedGrant),
            gte(cookEvents.at, grantSince),
            gte(cookEvents.createdAt, grantSince),
            lte(cookEvents.at, sql`clock_timestamp()`),
            notExists(earlier),
          ),
        ),
    );
    return saved;
  });
}
