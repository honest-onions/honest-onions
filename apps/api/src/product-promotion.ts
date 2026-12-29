import { Product, ProductId } from "@honestonions/recipe-schema";
import { z } from "zod";

const id = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value);

const reference = Product.pick({ id: true, slug: true, aliases: true }).shape;

const privateProduct = z.strictObject({
  ...reference,
  householdId: id,
  visibility: z.literal("private"),
  label: id,
  authorNotes: z.string().optional(),
});

const globalProduct = z.strictObject({
  ...reference,
  householdId: z.null(),
  visibility: z.literal("public"),
  label: id,
});

const implementation = z.strictObject({
  id,
  householdId: id,
  visibility: z.enum(["private", "household", "public"]),
  produces: z.array(ProductId),
  recipeName: z.string().optional(),
  authorNotes: z.string().optional(),
});

const pin = z.union([
  z.strictObject({
    implementation: id,
    version: id.optional(),
  }),
  z.strictObject({
    buy: z.strictObject({ sku: id.optional() }),
  }),
]);

// Supplied dependency facts are already resolved upstream.
const dependency = z.strictObject({
  householdId: id,
  productId: ProductId,
  consumerId: id,
  useId: id,
  pin,
  lockedVersion: id.optional(),
  downstreamIds: z.array(id),
});

const promotionView = z.strictObject({
  product: privateProduct,
  candidates: z.array(globalProduct),
  implementations: z.array(implementation),
  dependencies: z.array(dependency),
});

const promotionIntent = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("review") }),
  z.strictObject({ kind: z.literal("link"), globalProductId: ProductId }),
  z.strictObject({ kind: z.literal("propose"), publicLabel: id }),
]);

export type PromotionView = z.infer<typeof promotionView>;
export type PromotionIntent = z.infer<typeof promotionIntent>;

export type PublicProposal = { kind: "link"; globalProductId: string } | { kind: "propose"; label: string };

function reject(): never {
  throw new Error("Invalid promotion preview");
}

function uniqueIds(rows: readonly { id: string }[]): Set<string> {
  const ids = new Set(rows.map((row) => row.id));
  if (ids.size !== rows.length) reject();
  return ids;
}

/** Preview an explicit curator decision without changing Products, recipes or locks. */
export function previewProductPromotion(
  householdId: string,
  input: PromotionView,
  intent: PromotionIntent = { kind: "review" },
) {
  const parsed = promotionView.safeParse(input);
  const decision = promotionIntent.safeParse(intent);
  if (!parsed.success || !decision.success) reject();

  const { product, candidates, implementations, dependencies } = parsed.data;
  if (product.householdId !== householdId) reject();

  const globals = uniqueIds(candidates);
  if (globals.has(product.id)) reject();

  const recipes = uniqueIds(implementations);
  for (const recipe of implementations) {
    if (recipe.householdId !== householdId) reject();
  }

  const uses = new Map<string, Set<string>>();
  for (const row of dependencies) {
    if (
      row.householdId !== householdId ||
      row.productId !== product.id ||
      !recipes.has(row.consumerId) ||
      row.downstreamIds.some((recipeId) => !recipes.has(recipeId))
    ) {
      reject();
    }

    if ("implementation" in row.pin && !recipes.has(row.pin.implementation)) {
      reject();
    }
    if ("buy" in row.pin && row.lockedVersion !== undefined) reject();

    const seen = uses.get(row.consumerId) ?? new Set<string>();
    if (seen.has(row.useId)) reject();
    seen.add(row.useId);
    uses.set(row.consumerId, seen);
  }

  const action = decision.data;
  let publicProposal: PublicProposal | null = null;
  if (action.kind === "link") {
    if (!globals.has(action.globalProductId)) reject();
    publicProposal = { kind: "link", globalProductId: action.globalProductId };
  }
  if (action.kind === "propose") {
    // Only a separately supplied public label may leave the household.
    publicProposal = { kind: "propose", label: action.publicLabel };
  }

  return {
    privateReview: {
      product,
      candidates,
      ambiguous: candidates.length > 1,
      implementations,
      producerIds: implementations.filter((recipe) => recipe.produces.includes(product.id)).map((recipe) => recipe.id),
      dependencies,
    },
    publicProposal,
  };
}
