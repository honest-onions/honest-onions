import { localReferenceId, privateProductId } from "@honestonions/recipe-schema";
import { describe, expect, it } from "vitest";
import { previewProductPromotion } from "../src/product-promotion.ts";
import type { PromotionView } from "../src/product-promotion.ts";

function view(householdId: string): PromotionView {
  return {
    product: {
      id: privateProductId("local-cream"),
      slug: "local-cream",
      householdId,
      visibility: "private",
      label: "Soft cream",
      authorNotes: "Private product notes",
    },
    candidates: [
      {
        id: localReferenceId("p", "global-a"),
        slug: "global-a",
        householdId: null,
        visibility: "public",
        label: "Soft cream",
      },
      {
        id: localReferenceId("p", "global-b"),
        slug: "global-b",
        householdId: null,
        visibility: "public",
        label: "Soft cream",
      },
    ],
    implementations: [
      {
        id: "maker",
        householdId,
        visibility: "private",
        produces: [privateProductId("local-cream")],
        recipeName: "Family cream recipe",
        authorNotes: "Private preparation notes",
      },
      { id: "cake", householdId, visibility: "household", produces: [localReferenceId("p", "cake")] },
      { id: "dessert", householdId, visibility: "public", produces: [localReferenceId("p", "dessert")] },
    ],
    dependencies: [
      {
        householdId,
        productId: privateProductId("local-cream"),
        consumerId: "cake",
        useId: "filling",
        pin: { implementation: "maker", version: "version-1" },
        lockedVersion: "version-1",
        downstreamIds: ["dessert"],
      },
      {
        householdId,
        productId: privateProductId("local-cream"),
        consumerId: "cake",
        useId: "topping",
        pin: { buy: { sku: "private-sku" } },
        downstreamIds: ["dessert"],
      },
    ],
  };
}

describe("Product promotion preview", () => {
  it("keeps identical labels and local ids isolated by household", () => {
    const a = view("a");
    const b = view("b");
    const first = previewProductPromotion("a", a);
    const second = previewProductPromotion("b", b);

    expect(first.privateReview.product).toEqual(a.product);
    expect(second.privateReview.product).toEqual(b.product);
    expect(first.privateReview.dependencies).toEqual(a.dependencies);
    expect(second.privateReview.dependencies).toEqual(b.dependencies);
    expect(() => previewProductPromotion("a", b)).toThrow("Invalid promotion preview");
  });

  it("keeps same-slug household and shared Products distinct until an explicit link", () => {
    const input = view("a");
    const { slug, label } = input.product;
    const id = localReferenceId("p", slug);
    input.candidates = [{ id, slug, label, householdId: null, visibility: "public" }];
    const review = previewProductPromotion("a", input);
    expect(review.publicProposal).toBeNull();
    expect(review.privateReview.product.id).not.toBe(id);
    const link = { kind: "link", globalProductId: id } as const;
    const linked = previewProductPromotion("a", input, link);
    expect(linked.publicProposal).toStrictEqual(link);
    expect(linked.privateReview).toEqual(review.privateReview);
    expect(linked.privateReview.producerIds).toEqual(["maker"]);
  });

  it("reports ambiguous matches without selecting or merging a Product", () => {
    const input = view("a");
    const result = previewProductPromotion("a", input);

    expect(result.privateReview.ambiguous).toBe(true);
    expect(result.privateReview.candidates).toEqual(input.candidates);
    expect(result.publicProposal).toBeNull();

    input.candidates = input.candidates.slice(0, 1);
    const single = previewProductPromotion("a", input);
    expect(single.privateReview.ambiguous).toBe(false);
    expect(single.publicProposal).toBeNull();
  });

  it("links only the selected global id and preserves private impacts and locks", () => {
    const input = view("a");
    const before = structuredClone(input);
    const result = previewProductPromotion("a", input, {
      kind: "link",
      globalProductId: localReferenceId("p", "global-b"),
    });

    expect(result.publicProposal).toStrictEqual({
      kind: "link",
      globalProductId: localReferenceId("p", "global-b"),
    });
    expect(result.privateReview.producerIds).toEqual(["maker"]);
    expect(result.privateReview.product).toStrictEqual(before.product);
    expect(result.privateReview.implementations).toStrictEqual(before.implementations);
    expect(result.privateReview.dependencies).toStrictEqual(before.dependencies);
    expect(input).toStrictEqual(before);
  });

  it("proposes only the explicitly supplied public label", () => {
    const input = view("a");
    input.candidates = [];
    const result = previewProductPromotion("a", input, {
      kind: "propose",
      publicLabel: "Whipped cream, soft peaks",
    });

    expect(result.publicProposal).toStrictEqual({
      kind: "propose",
      label: "Whipped cream, soft peaks",
    });
    expect(result.privateReview.product.label).toBe("Soft cream");
    expect(result.privateReview.implementations).toEqual(input.implementations);
    expect(result.privateReview.dependencies).toEqual(input.dependencies);
  });

  it("rejects unknown targets and blank public labels", () => {
    const input = view("a");
    expect(() =>
      previewProductPromotion("a", input, { kind: "link", globalProductId: localReferenceId("p", "unknown") }),
    ).toThrow("Invalid promotion preview");
    expect(() => previewProductPromotion("a", input, { kind: "propose", publicLabel: " " })).toThrow(
      "Invalid promotion preview",
    );
  });

  it("rejects foreign recipes and dependencies even when local ids coincide", () => {
    const a = view("a");
    const b = view("b");
    expect(() => previewProductPromotion("a", { ...a, implementations: b.implementations })).toThrow(
      "Invalid promotion preview",
    );
    expect(() => previewProductPromotion("a", { ...a, dependencies: b.dependencies })).toThrow(
      "Invalid promotion preview",
    );
  });

  it("rejects duplicate identities, duplicate uses and local/global id collisions", () => {
    const input = view("a");
    const { candidates, implementations, dependencies } = input;
    const invalid = [
      { ...input, candidates: [...candidates, ...candidates] },
      { ...input, implementations: [...implementations, ...implementations] },
      { ...input, dependencies: [...dependencies, ...dependencies] },
      { ...input, product: { ...input.product, id: localReferenceId("p", "global-a") }, dependencies: [] },
    ];

    for (const row of invalid) {
      expect(() => previewProductPromotion("a", row)).toThrow("Invalid promotion preview");
    }
  });

  it("rejects unrelated Products and unresolved private references", () => {
    const input = view("a");
    const invalid = [
      { productId: localReferenceId("p", "other-product") },
      { consumerId: "unknown" },
      { pin: { implementation: "unknown" } },
      { downstreamIds: ["unknown"] },
    ];

    for (const change of invalid) {
      const dependencies = input.dependencies.map((row) => ({ ...row, ...change }));
      expect(() => previewProductPromotion("a", { ...input, dependencies })).toThrow("Invalid promotion preview");
    }
  });
});
