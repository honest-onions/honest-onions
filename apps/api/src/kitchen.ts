import { schema, withNamespace } from "@honestonions/db";
import { resolveEquipment, type ResolvedEquipment } from "@honestonions/engines/core";
import { EquipmentItem, EquipmentSnapshot } from "@honestonions/recipe-schema";
import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { containsInvalidJsonbText } from "./jsonb.ts";
import { registry } from "./references.ts";

// The scheduler allocates one lane per stateful item. Bound total work even across duplicate rows.
const MAX_ITEMS = 1024;

/** Apply the same server resource limit to a confirmed inventory and a stored Cook's equipment. */
function withinKitchenLimit(kitchen: ResolvedEquipment): boolean {
  return kitchen.items.reduce((total, item) => total + item.count, 0) <= MAX_ITEMS;
}

const privateKitchen = z.object({
  equipment: EquipmentSnapshot.pick({ id: true, name: true })
    .extend({
      items: z.array(EquipmentItem.required({ count: true, holds: true, unattended: true, attributes: true })),
      issues: z.array(z.string()),
    })
    .refine(withinKitchenLimit)
    .optional(),
  // As in the household editor, null records the template. An absent or invalid revision proves nothing.
  kitchenRevision: z.uuid().nullable().optional().catch(undefined),
});

type CookKitchen =
  | { source: "confirmed"; revision: string; equipment: ResolvedEquipment }
  | { source: "template"; equipment: ResolvedEquipment }
  | { source: "unknown"; equipment: ResolvedEquipment | undefined };

/**
 * A revision confirms the household inventory only. Individual assignments and usable limits need their own evidence.
 * An older snapshot can still be replayed without knowing its source.
 */
export function storedCookKitchen(timeline: unknown): CookKitchen {
  const { equipment, kitchenRevision } = privateKitchen.parse(timeline);
  if (equipment === undefined || kitchenRevision === undefined) return { source: "unknown", equipment };
  if (kitchenRevision === null) return { source: "template", equipment };
  return { source: "confirmed", revision: kitchenRevision, equipment };
}

function validatedProfile(input: unknown) {
  const parsed = EquipmentSnapshot.safeParse(input);
  if (!parsed.success || containsInvalidJsonbText(parsed.data)) return undefined;
  const kitchen = resolveEquipment(parsed.data, registry);
  if (kitchen.issues.length > 0 || !withinKitchenLimit(kitchen)) return undefined;
  return { snapshot: parsed.data, kitchen };
}

const profiles = schema.kitchenProfiles;

/** Return both the editable inventory and its current resolution. Only an absent profile means use the template. */
export async function loadKitchenProfile(db: NodePgDatabase, householdId: string) {
  const [row] = await withNamespace(db, householdId, (tx) =>
    tx.select().from(profiles).where(eq(profiles.namespaceId, householdId)),
  );
  if (row === undefined) return undefined;
  const profile = validatedProfile(row.snapshot);
  if (profile === undefined) throw new Error("invalid stored kitchen profile");
  return { revision: row.revision, ...profile };
}

type SaveResult = { ok: true; revision: string } | { ok: false; reason: "invalid" | "conflict" };

/** Save a confirmed snapshot only if its revision still matches. A null expectation creates the first profile. */
export async function saveKitchenProfile(
  db: NodePgDatabase,
  householdId: string,
  change: { expected: string | null; snapshot: unknown },
): Promise<SaveResult> {
  const { expected } = change;
  const profile = validatedProfile(change.snapshot);
  if (profile === undefined || (expected !== null && !z.uuid().safeParse(expected).success))
    return { ok: false, reason: "invalid" };

  const { snapshot } = profile;
  const [saved] = await withNamespace(db, householdId, (tx) =>
    expected === null
      ? tx
          .insert(profiles)
          .values({ namespaceId: householdId, snapshot })
          .onConflictDoNothing()
          .returning({ revision: profiles.revision })
      : tx
          .update(profiles)
          .set({ snapshot, revision: sql`gen_random_uuid()` })
          .where(and(eq(profiles.namespaceId, householdId), eq(profiles.revision, expected)))
          .returning({ revision: profiles.revision }),
  );
  return saved === undefined ? { ok: false, reason: "conflict" } : { ok: true, revision: saved.revision };
}
