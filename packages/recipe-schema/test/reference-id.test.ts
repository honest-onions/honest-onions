import { describe, expect, it } from "vitest";
import {
  EquipmentItem,
  EquipmentType,
  EquipmentTypeId,
  Implementation,
  Product,
  ProductId,
  TechniqueId,
  canonicalProduct,
  contentId,
  localReferenceId,
  referenceId,
} from "../src/index.ts";

const product = "p-7q3k5rh2nu9";
const equipment = "e-6u5qxngz92b";
const technique = "t-42nz8uvsa7p";

describe("checked reference IDs", () => {
  it.each([
    ["p", product, ProductId],
    ["e", equipment, EquipmentTypeId],
    ["t", technique, TechniqueId],
  ] as const)("checks the %s example, including the kind", (kind, id, schema) => {
    expect(referenceId(kind, id.slice(2, -1))).toBe(id);
    expect(schema.parse(id)).toBe(id);
    for (const other of [product, equipment, technique].filter((x) => x !== id))
      expect(schema.safeParse(other).success).toBe(false);
  });

  it.each([
    "stock-chicken",
    "p-7q3k5rh2nu8",
    "p-7q3k5rh2nu",
    "p-7q3k5rh2nu99",
    "p-7q3k5rh2Nu9",
    "p-7q3k5rh2nu0",
    "p_7q3k5rh2nu9",
    "p-42nz8uvsa7p",
  ])("rejects %s", (id) => {
    expect(ProductId.safeParse(id).success).toBe(false);
  });

  it("mints a reproducible candidate only from a valid payload", () => {
    expect(localReferenceId("p", "milk")).toBe("p-a8wevtwfthh");
    for (const payload of ["1", "23456789ai", "23456789abx"]) expect(() => referenceId("p", payload)).toThrow();
  });

  it("keeps names mutable and reserves ID syntax even with a bad checksum", () => {
    const record = { id: product, slug: "stock-chicken", name: "Stock" };
    const renamed = { ...record, slug: "chicken-stock", aliases: ["chicken broth", record.slug] };
    expect(Product.parse(renamed).id).toBe(record.id);
    expect(contentId(canonicalProduct(record))).not.toBe(contentId(canonicalProduct(renamed)));
    for (const patch of [
      { slug: undefined },
      { slug: equipment },
      { aliases: ["p-7q3k5rh2nu8"] },
      { base: "chicken" },
      { is_a: [technique] },
    ])
      expect(Product.safeParse({ ...record, ...patch }).success).toBe(false);
  });

  it("checks equipment declarations, substitutions and inventory", () => {
    const bowl = { id: equipment, slug: "bowl", name: "Bowl", unattended: true };
    expect(EquipmentType.parse(bowl)).toEqual(bowl);
    for (const patch of [{ slug: undefined }, { id: product }, { satisfies: ["pot"] }, { aliases: [technique] }])
      expect(EquipmentType.safeParse({ ...bowl, ...patch }).success).toBe(false);
    expect(EquipmentItem.safeParse({ type: "bowl" }).success).toBe(false);
  });

  const op = { id: "mix", kind: "op", technique, text: "Mix." };
  const recipe = {
    id: "soup",
    produces: [{ port: "out", product }],
    params: {},
    nodes: [op],
    outputs: { out: { from: "mix" } },
  };
  it.each([
    { params: { peak: { kind: "state", of: "cream.peak", default: "soft" } } },
    { params: { peak: { kind: "state", of: "p-7q3k5rh2nu8.peak", default: "soft" } } },
    { equipment: { bowl: { type: product } } },
    { equipment: { bowl: { choice: [{ type: equipment }, { type: "bowl" }] } } },
    { nodes: [{ ...op, out: { out: { product: "cream" } } }] },
    { nodes: [{ ...op, storage: [{ exit: { technique: "thaw", text: "Thaw." } }] }] },
    {
      nodes: [{ id: "c", kind: "choice", default: "a", options: { a: { inputs: [{ product: "cream", qty: "1" }] } } }],
    },
    {
      nodes: [
        {
          id: "s",
          kind: "use",
          product,
          qty: "1",
          measured: "after",
          select: { implementation: "mix" },
          bind: { x: { product: "cream" } },
        },
      ],
    },
  ])("rejects a malformed nested reference in %j", (patch) => {
    expect(Implementation.safeParse({ ...recipe, ...patch }).success).toBe(false);
  });
});
