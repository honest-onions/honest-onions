import { compareCodeUnits, isA, type Library } from "@honestonions/engines/core";
import { usablePantryQuantity } from "@honestonions/engines/scale";
import {
  canonicalProblems,
  cmp,
  contentId,
  isCanonicalQuantity,
  measureKey,
  parseQuantity,
  ProductId,
  ZERO,
} from "@honestonions/recipe-schema";
import { z } from "zod";

const identifier = z
  .string()
  .min(1)
  .max(256, { abort: true })
  .refine((s) => s === s.trim() && !s.includes("\0") && !canonicalProblems(s).length);

const packQuantity = z
  .string()
  .max(256, { abort: true })
  .refine((text) => {
    if (!isCanonicalQuantity(text)) return false;
    const qty = parseQuantity(text);
    const [term] = qty.terms;
    if (!term || qty.terms.length !== 1 || !usablePantryQuantity(qty) || cmp(term.lo, ZERO) <= 0) return false;
    const key = measureKey(term);
    return key === "mass" || key === "volume" || key === "count" || key.startsWith("named:");
  });

const pack = z.strictObject({
  sku: identifier,
  product: ProductId,
  quantity: packQuantity,
  barcodes: z.array(identifier),
});

// ADR-011. A separate reviewed join can point at an existing SKU. It cannot define a package.
const catalog = z.strictObject({
  source: identifier,
  link: z.url({ protocol: /^https$/ }).refine((url) => !canonicalProblems(url).length),
  links: z.array(z.strictObject({ barcode: identifier, sku: identifier })),
});

export const HouseholdSkus = z.strictObject({
  links: z.array(z.strictObject({ householdId: identifier, sharedProduct: ProductId, product: ProductId })),
  overrides: z.array(pack.extend({ householdId: identifier, barcodes: z.array(identifier).min(1) })),
});
export const BarcodeScan = z.strictObject({ scanId: identifier, barcode: identifier, requestedProduct: ProductId });
export const PackageConfirmation = z.strictObject({
  confirmed: z.literal(true),
  revision: identifier,
  scope: z.enum(["household", "shared"]),
  sku: identifier,
});

export const SharedSku = pack;
export type SharedSku = z.infer<typeof SharedSku>;
export type LinkedBarcodes = z.infer<typeof catalog>;
export type HouseholdSkus = z.infer<typeof HouseholdSkus>;
export type BarcodeScan = z.infer<typeof BarcodeScan>;
export type PackageConfirmation = z.infer<typeof PackageConfirmation>;

const details = pack.omit({ barcodes: true });
export const SkuCandidate = z.union([
  details.extend({ scope: z.literal("shared"), sharedProduct: ProductId }),
  details.extend({ scope: z.literal("household") }),
]);
type Candidate = z.infer<typeof SkuCandidate>;
export const BarcodeAttribution = catalog.pick({ source: true, link: true });

export type BarcodeResult = { attribution?: z.infer<typeof BarcodeAttribution> } & (
  | { status: "invalid-scan" }
  | { status: "unconfirmed" }
  | { status: "unknown" | "wrong-product" | "needs-mapping" | "stale" }
  | { status: "review" | "ambiguous"; scan: BarcodeScan; revision: string; candidates: Candidate[] }
  | { status: "confirmed"; scan: BarcodeScan; householdId: string; pack: Candidate }
);

function invalid(): never {
  throw new Error("Invalid SKU registry snapshot");
}

function indexAliases(aliases: Map<string, Set<string>>, barcode: string, sku: string) {
  const ids = aliases.get(barcode) ?? new Set<string>();
  ids.add(sku);
  aliases.set(barcode, ids);
}

/** Validate the entire private snapshot before using or persisting any of its rows. */
export function indexHouseholdSkus(householdId: string, view: unknown) {
  const parsed = HouseholdSkus.safeParse(view);
  if (!parsed.success || !identifier.safeParse(householdId).success) return undefined;
  const links = new Map<string, string>();
  for (const row of parsed.data.links) {
    if (row.householdId !== householdId || links.has(row.sharedProduct)) return undefined;
    links.set(row.sharedProduct, row.product);
  }

  const overrides = new Map<string, Candidate>();
  const skus = new Set<string>();
  for (const { householdId: owner, barcodes, sku, product, quantity } of parsed.data.overrides) {
    if (owner !== householdId || skus.has(sku)) return undefined;
    skus.add(sku);
    for (const barcode of barcodes) {
      if (overrides.has(barcode)) return undefined;
      overrides.set(barcode, { scope: "household", sku, product, quantity });
    }
  }
  return { snapshot: parsed.data, links, overrides };
}

/** Index independently authored shared packages and optional linked evidence once per snapshot. */
export function buildSkuRegistry(entries: readonly SharedSku[], evidence?: LinkedBarcodes) {
  const shared = pack.array().safeParse(entries);
  const linked = catalog.optional().safeParse(evidence);
  if (!shared.success || !linked.success) invalid();

  const products = new Set<string>();
  const packages = new Map<string, SharedSku>();
  const aliases = new Map<string, Set<string>>();
  for (const row of shared.data) {
    if (packages.has(row.sku)) invalid();
    products.add(row.product);
    packages.set(row.sku, row);
    for (const barcode of row.barcodes) indexAliases(aliases, barcode, row.sku);
  }
  const external = new Map<string, Set<string>>();
  for (const { barcode, sku } of linked.data?.links ?? []) indexAliases(external, barcode, sku);

  /** Re-evaluate against the current authorized household and current registry on every confirmation. */
  function lookup(
    householdId: string,
    lib: Pick<Library, "products">,
    view: HouseholdSkus,
    input: BarcodeScan,
    decision?: PackageConfirmation,
  ): BarcodeResult {
    const { links, overrides } = indexHouseholdSkus(householdId, view) ?? invalid();
    const parsed = BarcodeScan.safeParse(input);
    if (!parsed.success) return { status: "invalid-scan" };
    const { barcode, requestedProduct } = parsed.data;
    const matches = external.get(barcode);
    const credit =
      matches && linked.data ? { attribution: { source: linked.data.source, link: linked.data.link } } : {};

    if (!lib.products.has(requestedProduct)) return { status: "stale", ...credit };
    const correction = overrides.get(barcode);
    const choices: Candidate[] = [];
    if (correction) {
      // A stale or incompatible correction still shadows the shared match for this barcode.
      choices.push(correction);
    } else {
      const ids = new Set([...(aliases.get(barcode) ?? []), ...(matches ?? [])]);
      if (!ids.size) return { status: decision ? "stale" : "unknown", ...credit };
      for (const sku of [...ids].sort(compareCodeUnits)) {
        const row = packages.get(sku);
        if (!row) return { status: "stale", ...credit };
        const product = links.get(row.product);
        if (!product) return { status: decision ? "stale" : "needs-mapping", ...credit };
        choices.push({ scope: "shared", sku, sharedProduct: row.product, product, quantity: row.quantity });
      }
    }

    if (choices.some(({ product }) => !lib.products.has(product))) return { status: "stale", ...credit };
    const candidates = choices.filter(({ product }) => isA(lib, product, requestedProduct));
    if (!candidates.length) return { status: decision ? "stale" : "wrong-product", ...credit };
    const revision = contentId({ householdId, scan: parsed.data, candidates, ...credit });
    if (decision === undefined) {
      const status = candidates.length === 1 ? "review" : "ambiguous";
      return { status, scan: parsed.data, revision, candidates, ...credit };
    }
    const action = PackageConfirmation.safeParse(decision);
    if (!action.success) return { status: "unconfirmed", ...credit };
    const selected = candidates.find(({ scope, sku }) => action.data.scope === scope && action.data.sku === sku);
    if (!selected || action.data.revision !== revision) return { status: "stale", ...credit };
    return { status: "confirmed", householdId, scan: parsed.data, pack: selected, ...credit };
  }

  return { lookup, hasProduct: (id: string) => products.has(id) };
}
