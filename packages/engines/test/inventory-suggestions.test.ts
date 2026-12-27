import { describe, expect, it } from "vitest";
import { EquipmentSnapshot, EquipmentType } from "@honestonions/recipe-schema";
import {
  buildEquipmentRegistry,
  type CookEquipmentObservation,
  resolveEquipment,
  suggestInventoryChanges,
} from "../src/core/index.ts";

const registry = buildEquipmentRegistry(
  [
    { id: "pot" },
    { id: "oven-pot", aliases: ["casserole"], satisfies: ["pot"] },
    { id: "large-pot", satisfies: ["oven-pot"] },
    { id: "bowl", aliases: ["mixing-bowl"] },
    { id: "foil", consumable: true },
  ].map((type) => EquipmentType.parse({ name: type.id, unattended: false, ...type })),
);

function kitchen(items: EquipmentSnapshot["items"] = []) {
  return resolveEquipment(
    EquipmentSnapshot.parse({ format: "recipe-graph/1.0", id: "home", name: "Home", items }),
    registry,
  );
}

const use = {
  cookId: "cook-1",
  slot: "soup/pan",
  kind: "confirmed-use",
  source: "household",
  type: "oven-pot",
} as const;

describe("inventory suggestions from past Cooks", () => {
  it("uses the confirmed item, never the recipe requirement or a tentative binding", () => {
    const observations: CookEquipmentObservation[] = [
      { cookId: use.cookId, slot: use.slot, kind: "requirement", type: "pot" },
      { ...use, cookId: "cook-2", slot: "mix", kind: "unconfirmed", type: "bowl" },
      { cookId: "cook-3", slot: "mix", kind: "requirement", type: "bowl" },
      use,
    ];
    expect(suggestInventoryChanges(kitchen([{ type: "pot" }]), registry, observations)).toEqual([
      { type: "oven-pot", evidence: [{ cookId: "cook-1", slot: "soup/pan" }] },
    ]);
  });

  it("groups aliases and repeated uses as sorted evidence for one addition without inferring a count", () => {
    const observations = [
      { ...use, cookId: "cook-2", type: "casserole" },
      use,
      { ...use, type: "casserole" },
      { ...use, slot: "beans/pan" },
      { ...use, slot: "mix", type: "mixing-bowl" },
    ];
    const expected = [
      { type: "bowl", evidence: [{ cookId: "cook-1", slot: "mix" }] },
      {
        type: "oven-pot",
        evidence: [
          { cookId: "cook-1", slot: "beans/pan" },
          { cookId: "cook-1", slot: "soup/pan" },
          { cookId: "cook-2", slot: "soup/pan" },
        ],
      },
    ];
    expect(suggestInventoryChanges(kitchen(), registry, observations)).toEqual(expected);
    expect(suggestInventoryChanges(kitchen(), registry, observations.toReversed())).toEqual(expected);
  });

  it("excludes conflicting types and borrowed uses only at the disputed Cook and slot", () => {
    const observations: CookEquipmentObservation[] = [
      use,
      { ...use, type: "pot" },
      use,
      { ...use, slot: "other", source: "borrowed" },
      { ...use, slot: "other", type: "casserole" },
      { ...use, cookId: "cook-2" },
      { ...use, cookId: "cook-3", source: "borrowed", type: "bowl" },
    ];
    for (const order of [observations, observations.toReversed()]) {
      expect(suggestInventoryChanges(kitchen(), registry, order)).toEqual([
        { type: "oven-pot", evidence: [{ cookId: "cook-2", slot: "soup/pan" }] },
      ]);
    }
  });

  it("requires attributable household evidence for registered, non-consumable equipment", () => {
    expect(suggestInventoryChanges(kitchen(), registry, [])).toEqual([]);
    expect(
      suggestInventoryChanges(kitchen(), registry, [
        { ...use, cookId: "" },
        { ...use, slot: "  " },
        { kind: "confirmed-use", source: "household", type: "pot" },
        { kind: "confirmed-use", cookId: "cook-2", slot: "a", type: "bowl" },
        { ...use, slot: "b", type: "unknown" },
        { ...use, slot: "c", type: "foil" },
        { kind: "confirmed-use", cookId: "cook-3", slot: "d", source: "household" },
      ]),
    ).toEqual([]);
  });

  it("respects aliases and transitive coverage without changing counts or household overrides", () => {
    const profile = kitchen([
      { type: "mixing-bowl", count: 1 },
      { type: "large-pot", count: 2, holds: 3, unattended: true, attributes: { lid: true } },
    ]);
    const observations = [
      { ...use, type: "bowl" },
      { ...use, type: "mixing-bowl", cookId: "cook-2" },
      { ...use, type: "pot", slot: "beans/pan" },
    ];
    const before = structuredClone({ profile, observations });
    expect(suggestInventoryChanges(profile, registry, observations)).toEqual([]);
    expect({ profile, observations }).toEqual(before);
  });
});
