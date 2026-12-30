import { buildLibrary } from "@honestonions/engines/core";
import { Bundle, FORMAT, localReferenceId, privateProductId } from "@honestonions/recipe-schema";
import { expect, test } from "vitest";
import { readSharedSkus } from "../src/shared-sku-registry.ts";

// Synthetic packages only. Household links and the Product library are supplied separately at lookup.
const sharedProduct = localReferenceId("p", "oats");
const oats = privateProductId("oats");
const small = { sku: "small", product: sharedProduct, quantity: "17/13 g", barcodes: ["001", "Box-A"] };
const large = { ...small, sku: "large", quantity: "1 kg", barcodes: ["001"] };

test("reviewed shared packages preserve exact aliases, ambiguity and the household Product boundary", () => {
  const { registry } = readSharedSkus(JSON.stringify({ packages: [small, large], retired: ["old"] }));
  const lib = buildLibrary([
    Bundle.parse({ format: FORMAT, products: [{ id: oats, slug: "oats", name: "Oats" }], implementations: [] }),
  ]);
  const householdId = "home";
  const links = [{ householdId, sharedProduct, product: oats }];
  const lookup = (barcode: string, mapping = links) =>
    registry.lookup(
      householdId,
      lib,
      { links: mapping, overrides: [] },
      { scanId: "s", barcode, requestedProduct: oats },
    );

  expect(registry.hasProduct(sharedProduct)).toBe(true);
  expect(registry.hasProduct(oats)).toBe(false);
  expect(lookup("001", [])).toEqual({ status: "needs-mapping" });
  expect(lookup("001")).toMatchObject({
    status: "ambiguous",
    candidates: [{ sku: "large" }, { sku: "small" }],
  });
  expect(lookup("Box-A")).toMatchObject({
    status: "review",
    candidates: [{ scope: "shared", sku: "small", sharedProduct, product: oats, quantity: "17/13 g" }],
  });
  expect(lookup("1")).toEqual({ status: "unknown" });
  expect(lookup("box-a")).toEqual({ status: "unknown" });
  const retired = readSharedSkus(JSON.stringify({ packages: [], retired: ["small", "large"] }));
  expect(retired.registry.hasProduct(sharedProduct)).toBe(false);
});

test("rejects the entire repository file on invalid packages, conflicting IDs or mixed sources", () => {
  const source = { packages: [small], retired: [] };
  for (const data of [
    { ...source, catalog: { links: [] } },
    { ...source, overrides: [] },
    { ...source, retired: ["small"] },
    { ...source, retired: ["gone", "gone"] },
    { ...source, retired: [" gone"] },
    { ...source, packages: [small, small] },
    ...[
      { product: "oats" },
      { quantity: "0 g" },
      { quantity: "2/4 L" },
      { barcodes: [] },
      { barcodes: ["001", "001"] },
      { barcodes: [1] },
      { barcodes: ["001 "] },
      { householdId: "private" },
      { rawRecord: "catalog" },
    ].map((change) => ({ ...source, packages: [small, { ...large, ...change }] })),
  ])
    expect(() => readSharedSkus(JSON.stringify(data))).toThrow();
  expect(() => readSharedSkus('{"packages":[],"retired":[],"retired":[]}')).toThrow(/duplicate key/);
});
