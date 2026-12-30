// Household packages and reviewed Product links only. The caller supplies the current shared registry separately.
import { randomUUID } from "node:crypto";
import { schema, type Transaction } from "@honestonions/db";
import { Product } from "@honestonions/recipe-schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { type HouseholdActor, withHouseholdMember } from "./household-member.ts";
import {
  type BarcodeResult,
  type BarcodeScan,
  type buildSkuRegistry,
  HouseholdSkus,
  indexHouseholdSkus,
  type PackageConfirmation,
} from "./sku-registry.ts";

type Registry = ReturnType<typeof buildSkuRegistry>;
type RegistrySource = Registry | (() => Registry);
// A shared snapshot may be replaced while an HTTP request waits for database locks.
const currentRegistry = (source: RegistrySource) => (typeof source === "function" ? source() : source);
const { householdSkus, products } = schema;

interface Saved {
  revision: string | null;
  snapshot: HouseholdSkus;
}

async function current(tx: Transaction, namespaceId: string): Promise<Saved> {
  const [row] = await tx.select().from(householdSkus).where(eq(householdSkus.namespaceId, namespaceId));
  if (!row) return { revision: null, snapshot: { links: [], overrides: [] } };
  const parsed = indexHouseholdSkus(namespaceId, row.snapshot);
  if (!parsed) throw new Error("Invalid stored household SKU snapshot");
  return { revision: row.revision, snapshot: parsed.snapshot };
}

/** Load corrections for editing even if a Product has since disappeared. No membership returns undefined. */
export function loadHouseholdSkus(db: NodePgDatabase, actor: HouseholdActor) {
  return withHouseholdMember(db, actor, current);
}

// Hold the referenced Products through commit. A missing or mismatched body cannot establish identity.
async function householdProducts(tx: Transaction, namespaceId: string, ids?: Set<string>) {
  const rows = await tx
    .select({ id: products.id, body: products.body })
    .from(products)
    .where(and(eq(products.namespaceId, namespaceId), ids && inArray(products.id, [...ids])))
    .for("share");
  const held = new Map<string, Product>();
  for (const { id, body } of rows) {
    const product = Product.safeParse(body);
    if (product.success && product.data.id === id) held.set(id, product.data);
  }
  return held;
}

export const HouseholdSkuChange = z.strictObject({
  expected: z.uuid().nullable(),
  reviewed: z.literal(true),
  snapshot: HouseholdSkus.extend({
    overrides: z.array(HouseholdSkus.shape.overrides.element.partial({ sku: true })),
  }),
});

type SaveResult =
  | { ok: true; revision: string; snapshot: HouseholdSkus }
  | { ok: false; reason: "conflict" | "invalid" | "missing-product" };

/**
 * Replace one household's reviewed snapshot. Omit the SKU for a new package. Existing IDs can change
 * aliases only. A removal leaves a fresh revision, even when it removes the very last correction.
 */
export function saveHouseholdSkus(db: NodePgDatabase, actor: HouseholdActor, source: RegistrySource, input: unknown) {
  // Capture the reviewed data before waiting on membership or another transaction.
  const change = HouseholdSkuChange.safeParse(input);
  return withHouseholdMember<SaveResult>(db, actor, async (tx, namespaceId) => {
    if (!change.success) return { ok: false, reason: "invalid" };
    const { expected, snapshot: proposed } = change.data;
    const previous = await current(tx, namespaceId);
    if (previous.revision !== expected) return { ok: false, reason: "conflict" };

    const existing = new Map(previous.snapshot.overrides.map((row) => [row.sku, row]));
    const overrides = [];
    for (const row of proposed.overrides) {
      if (row.sku !== undefined) {
        const old = existing.get(row.sku);
        if (!old || old.product !== row.product || old.quantity !== row.quantity)
          return { ok: false, reason: "invalid" };
      }
      overrides.push({ ...row, sku: row.sku ?? randomUUID() });
    }
    const indexed = indexHouseholdSkus(namespaceId, { links: proposed.links, overrides });
    if (!indexed) return { ok: false, reason: "invalid" };
    const { snapshot } = indexed;
    const ids = new Set([...snapshot.links, ...snapshot.overrides].map(({ product }) => product));
    const held = await householdProducts(tx, namespaceId, ids);
    const registry = currentRegistry(source);
    if (held.size !== ids.size || snapshot.links.some(({ sharedProduct }) => !registry.hasProduct(sharedProduct)))
      return { ok: false, reason: "missing-product" };

    const [saved] =
      expected === null
        ? await tx
            .insert(householdSkus)
            .values({ namespaceId, snapshot })
            .onConflictDoNothing()
            .returning({ revision: householdSkus.revision })
        : await tx
            .update(householdSkus)
            .set({ snapshot, revision: sql`gen_random_uuid()` })
            .where(and(eq(householdSkus.namespaceId, namespaceId), eq(householdSkus.revision, expected)))
            .returning({ revision: householdSkus.revision });
    return saved ? { ok: true, revision: saved.revision, snapshot } : { ok: false, reason: "conflict" };
  });
}

/** Review or confirm against this member's current Products and corrections. Neither operation saves anything. */
export function lookupHouseholdSku(
  db: NodePgDatabase,
  actor: HouseholdActor,
  source: RegistrySource,
  scan: BarcodeScan,
  confirmation?: { expected: string | null; choice: PackageConfirmation },
) {
  const submitted = { ...scan };
  const expected = confirmation?.expected;
  const choice = confirmation && { ...confirmation.choice };
  return withHouseholdMember<{ revision: string | null; result: BarcodeResult }>(db, actor, async (tx, namespaceId) => {
    const library = { products: await householdProducts(tx, namespaceId) };
    const { revision, snapshot } = await current(tx, namespaceId);
    const result = currentRegistry(source).lookup(namespaceId, library, snapshot, submitted, choice);
    if (choice && expected !== revision) {
      const credit = result.attribution ? { attribution: result.attribution } : {};
      return { revision, result: { status: "stale", ...credit } };
    }
    return { revision, result };
  });
}
