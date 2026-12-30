import { schema, type Transaction } from "@honestonions/db";
import { expand, isPointQuantity, singleStepDemand } from "@honestonions/engines/core";
import { formatQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { and, desc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { readCookInstant } from "./cook-time.ts";
import { loadRecipe } from "./recipes.ts";
import { CookTimelineSchema } from "./routes/cooks.ts";
import { paramFits, unusableRecipeIssues } from "./routes/library.ts";
import { type TimingSession, withPersonalTiming } from "./timing-consent.ts";
import { estimatePrivateStepTime, timingEquipment } from "./timing-estimate.ts";
import { TIMING_EVENT_TYPES } from "./timing-samples.ts";

const { cooks, cookEvents, timingAttributions } = schema;
const MAX_EVENTS = 256;

interface Request {
  readonly expectedGrant: string;
  readonly cookId: string;
  readonly node: string;
  readonly priorSeconds: number;
}

type Cook = Pick<typeof cooks.$inferSelect, "namespaceId" | "id" | "params" | "choose" | "version">;

async function history(tx: Transaction, target: Cook, node: string, revision: string) {
  const { namespaceId, version, params, choose } = target;
  // Require identical expansion inputs. Both the Implementation and the
  // exact scaled quantity at the path can then be resolved once per read.
  const events = await tx
    .select({
      namespaceId: cookEvents.namespaceId,
      id: cookEvents.id,
      cookId: cookEvents.cookId,
      node: cookEvents.node,
      type: cookEvents.type,
      at: readCookInstant(cookEvents.at),
      createdAt: cookEvents.createdAt,
    })
    .from(timingAttributions)
    .innerJoin(cookEvents, and(eq(cookEvents.namespaceId, namespaceId), eq(cookEvents.id, timingAttributions.eventId)))
    .innerJoin(cooks, and(eq(cooks.namespaceId, namespaceId), eq(cooks.id, cookEvents.cookId)))
    .where(
      and(
        eq(timingAttributions.namespaceId, namespaceId),
        eq(timingAttributions.memberGrant, revision),
        eq(cookEvents.node, node),
        inArray(cookEvents.type, TIMING_EVENT_TYPES),
        ne(cooks.id, target.id),
        eq(cooks.version, version),
        eq(cooks.params, params),
        eq(cooks.choose, choose),
      ),
    )
    .orderBy(desc(cooks.createdAt), cooks.id)
    .limit(MAX_EVENTS + 1);

  // A cutoff through one Cook could drop its first start. Omit the whole Cook.
  const overflow = events[MAX_EVENTS]?.cookId;
  const ids = new Set(events.map((event) => event.cookId));
  if (overflow) ids.delete(overflow);
  if (!ids.size) return { events: [], runs: [] };

  // A restart with permission must never hide anonymous progress or another
  // member's part of a step. Only test for absence of this grant's link.
  const mixed = tx
    .select({ cookId: cookEvents.cookId })
    .from(cookEvents)
    .leftJoin(
      timingAttributions,
      and(
        eq(timingAttributions.namespaceId, namespaceId),
        eq(timingAttributions.memberGrant, revision),
        eq(timingAttributions.eventId, cookEvents.id),
      ),
    )
    .where(
      and(
        eq(cookEvents.namespaceId, namespaceId),
        inArray(cookEvents.cookId, [...ids]),
        eq(cookEvents.node, node),
        inArray(cookEvents.type, TIMING_EVENT_TYPES),
        isNull(timingAttributions.eventId),
      ),
    );
  const runs = await tx
    .select({ namespaceId: cooks.namespaceId, id: cooks.id, version: cooks.version, timeline: cooks.timeline })
    .from(cooks)
    .where(and(eq(cooks.namespaceId, namespaceId), inArray(cooks.id, [...ids]), notInArray(cooks.id, mixed)));
  return { events, runs };
}

function scheduledStep(stored: unknown, node: string) {
  const timeline = CookTimelineSchema.safeParse(stored).data;
  if (!timeline || timeline.issues.length) return undefined;
  const [task, duplicate] = timeline.tasks.filter((t) => t.node === node);
  return !duplicate && task?.kind === "step" ? task : undefined;
}

// A scale factor alone loses the qualifier on an approximate parameter.
function exactParameter(text: string) {
  const quantity = parseQuantity(text);
  return isPointQuantity(quantity) && !quantity.terms[0].approx;
}

/**
 * Estimate one step using this session's own linked history from other Cooks.
 * An unresolved step or unavailable permission returns undefined. A resolved
 * step without comparable observations keeps the supplied prior.
 */
export async function getPersonalStepEstimate(
  db: NodePgDatabase,
  actor: TimingSession,
  { expectedGrant, cookId, node, priorSeconds }: Request,
) {
  if (!z.uuid().safeParse(cookId).success || !node.trim()) return undefined;
  const session = { ...actor };
  const snapshot = await withPersonalTiming(db, session, expectedGrant, async (tx, grant) => {
    const [target] = await tx
      .select({
        namespaceId: cooks.namespaceId,
        id: cooks.id,
        version: cooks.version,
        params: cooks.params,
        choose: cooks.choose,
        timeline: cooks.timeline,
        collectedAt: sql`clock_timestamp()`.mapWith(cooks.createdAt),
      })
      .from(cooks)
      .where(and(eq(cooks.namespaceId, grant.namespaceId), eq(cooks.id, cookId)));
    if (!target) return undefined;
    return { target, grant, ...(await history(tx, target, node, grant.revision)) };
  });
  if (!snapshot) return undefined;

  // Resolve the locked Version and do the expansion without holding
  // membership, session or household locks. Never follow the moving ref.
  const { target, grant, events, runs } = snapshot;
  const { namespaceId, version, params, choose, collectedAt } = target;
  const task = scheduledStep(target.timeline, node);
  if (!task) return undefined;
  const loaded = await loadRecipe(db, namespaceId, version);
  if (!loaded || loaded.issues.length || unusableRecipeIssues(loaded).length) return undefined;
  const root = loaded.version.implementation;
  for (const [name, value] of Object.entries(params))
    if (!paramFits(root, name, value) || (root.params[name]?.kind !== "state" && !exactParameter(value)))
      return undefined;
  for (const impl of loaded.library.implementations.values())
    for (const param of Object.values(impl.params))
      if (param.kind !== "state" && (!exactParameter(param.default) || (param.step && !exactParameter(param.step))))
        return undefined;
  const expansion = expand(loaded.library, loaded.root, { params, choose });
  const [step, duplicate] = expansion.nodes.filter((n) => n.path === node);
  if (expansion.issues.length || !step || duplicate || step.rounds) return undefined;
  const demand = singleStepDemand(expansion, loaded.library, step);
  if (!demand) return undefined;
  const binding = { node, implementationId: step.impl, quantity: formatQuantity(demand) };
  const { userId, since } = grant;
  const estimate = estimatePrivateStepTime(
    { ...binding, namespaceId, version, userId, equipment: timingEquipment(task) },
    priorSeconds,
    runs.flatMap((run) => {
      const previous = scheduledStep(run.timeline, node);
      return previous ? [{ ...run, steps: [binding], timeline: { tasks: [previous] } }] : [];
    }),
    events.map((event) => ({ ...event, userId })),
    collectedAt,
    { namespaceId, enabled: true, since },
  );
  // Withdrawal, loss of membership or sign-out during expansion invalidates
  // the entire read, even if a new grant has since been issued.
  return withPersonalTiming(db, session, expectedGrant, () => estimate);
}
