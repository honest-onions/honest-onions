import { schema, type Transaction, withNamespace } from "@honestonions/db";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { holdSession } from "./auth.ts";

/** Pass the signed-in user and the household for which the action was requested. */
export interface HouseholdActor {
  readonly userId: string;
  readonly householdId: string;
  /** HTTP callers must still hold this session after waiting for membership. */
  readonly sessionId?: string;
}

/** Check the current household and hold membership through commit, including nested transactions. */
export async function withHouseholdMember<T>(
  db: NodePgDatabase,
  { userId, householdId, sessionId }: HouseholdActor,
  work: (tx: Transaction, namespaceId: string) => Promise<T>,
): Promise<T | undefined> {
  if (!z.uuid().safeParse(householdId).success) return undefined;
  return withNamespace(db, householdId, async (tx) => {
    const { household, member } = schema;
    const [held] = await tx
      .select({ namespaceId: member.householdId })
      .from(member)
      .innerJoin(household, eq(household.namespaceId, member.householdId))
      .where(and(eq(member.userId, userId), eq(member.householdId, householdId)))
      .for("share");
    if (!held) return undefined;
    if (sessionId !== undefined && !(await holdSession(tx, userId, sessionId))) return undefined;
    return work(tx, held.namespaceId);
  });
}
