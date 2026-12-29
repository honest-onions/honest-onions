import {
  Bundle,
  EquipmentSnapshot,
  type EquipmentType,
  FORMAT,
  implementationId,
  contentId,
  canonicalProduct,
} from "@honestonions/recipe-schema";
import { expect, it } from "vitest";
import { buildEquipmentRegistry, buildLibrary, expand, referenceLabels, resolveEquipment } from "../src/core/index.ts";
import { schedule, renderTimeline, stationDataOf } from "../src/schedule/index.ts";
import { equipmentId, productId, techniqueId } from "./references.ts";

const stock = { id: productId("stock"), slug: "stock", name: "Stock" };
const stockpot = { id: equipmentId("stockpot"), slug: "stockpot", name: "Stockpot", unattended: true };
const heat = techniqueId("heat");
const bundle = Bundle.parse({
  format: FORMAT,
  products: [stock],
  implementations: [
    {
      id: "stock",
      produces: [{ port: "stock", product: stock.id }],
      params: {},
      equipment: { stock: { type: stockpot.id } },
      nodes: [
        { id: "stock", kind: "input", product: stock.id, qty: "1 L" },
        {
          id: "heat",
          kind: "op",
          uses: ["stock"],
          technique: heat,
          text: "Heat.",
          in: ["stock"],
          time: { attention: "active", duration: "5 min" },
        },
      ],
      outputs: { stock: { from: "heat" } },
    },
  ],
});

it("keeps recipe identity, bindings and schedules stable across reference renames", () => {
  const renamed = { ...stock, slug: "broth", aliases: ["stock", "clear broth"] };
  const before = buildLibrary([bundle]);
  const after = buildLibrary([{ ...bundle, products: [renamed] }]);
  expect(after.issues).toEqual([]);
  expect(after.productsByName.get("broth")).toBe(renamed);
  expect(after.productsByName.get("stock")).toBe(renamed);
  expect(after.productsByName.get(stock.id)).toBe(renamed);
  expect(after.productsByName.has("clear broth")).toBe(false);
  expect(after.products.has("stock")).toBe(false);
  expect(contentId(canonicalProduct(renamed))).not.toBe(contentId(canonicalProduct(stock)));
  expect(implementationId(FORMAT, before.implementations.get("stock")!)).toBe(
    implementationId(FORMAT, after.implementations.get("stock")!),
  );

  const kitchen = EquipmentSnapshot.parse({ format: FORMAT, id: "home", name: "Home", items: [{ type: stockpot.id }] });
  function plan(lib: typeof before, type: EquipmentType, slug: string) {
    const registry = buildEquipmentRegistry([type]);
    expect(registry.byName.get("stockpot")?.id).toBe(stockpot.id);
    expect(registry.byName.get(type.slug)?.id).toBe(stockpot.id);
    const equipment = { registry, kitchen: resolveEquipment(kitchen, registry) };
    const exp = expand(lib, "stock");
    const tl = schedule(exp, lib, { equipment });
    expect(tl.issues).toEqual([]);
    expect(tl.tasks[0]?.resources).toContain(stockpot.id);
    const labels = referenceLabels({ techniques: new Map([[heat, { slug }]]) }, registry);
    expect(renderTimeline(tl, exp, 1080, labels)).toContain(`heat (${slug})  [${type.slug}]`);
    return { exp, tl };
  }
  expect(plan(after, { ...stockpot, slug: "stock-kettle", aliases: ["stockpot"] }, "warm")).toEqual(
    plan(before, stockpot, "heat"),
  );
});

it("excludes names claimed by different Products in either order while keeping exact IDs available", () => {
  const broth = { id: productId("broth"), slug: "broth", aliases: ["stock"], name: "Broth" };
  for (const products of [
    [stock, broth],
    [broth, stock],
  ]) {
    const lib = buildLibrary([{ ...bundle, products }]);
    expect(lib.issues).toEqual([`product stock names both ${products[0]!.id} and ${products[1]!.id}`]);
    expect(lib.productsByName.has("stock")).toBe(false);
    expect(lib.productsByName.get(stock.id)).toBe(stock);
    expect(lib.productsByName.get(broth.id)).toBe(broth);
  }
});

it("checks each station reference against its kind", () => {
  const data = {
    stations: [{ id: "stove", equipment: [stockpot.id] }],
    move: "1 s",
    wash: "1 s",
    raw_products: [stock.id],
    tethered_techniques: [heat],
  };
  expect(() => stationDataOf({ ...data, stations: [{ id: "stove", equipment: [heat] }] })).toThrow(/station equipment/);
  expect(() => stationDataOf({ ...data, raw_products: [heat] })).toThrow(/raw_products/);
  expect(() => stationDataOf({ ...data, tethered_techniques: [stock.id] })).toThrow(/tethered_techniques/);
});
