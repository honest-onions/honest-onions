import { equipmentId } from "./references.ts";
import { expect, it } from "vitest";
import { EquipmentType } from "@honestonions/recipe-schema";
import { buildEquipmentRegistry, canServe } from "../src/core/index.ts";

it.each([
  { satisfies: [equipmentId("missing"), equipmentId("pot")] },
  { satisfies: [equipmentId("pot"), equipmentId("missing")] },
])("reports but skips the unknown type when a Dutch oven satisfies $satisfies", ({ satisfies }) => {
  const reg = buildEquipmentRegistry([
    EquipmentType.parse({
      id: equipmentId("dutch-oven"),
      slug: "dutch-oven",
      name: "Dutch oven",
      unattended: true,
      satisfies,
    }),
    EquipmentType.parse({ id: equipmentId("pot"), slug: "pot", name: "Pot", unattended: true }),
    EquipmentType.parse({ id: equipmentId("bowl"), slug: "bowl", name: "Bowl", unattended: true }),
  ]);

  expect(reg.issues).toEqual([`equipment type dutch-oven: satisfies unknown type ${equipmentId("missing")}`]);
  expect(canServe(reg, "dutch-oven", "pot")).toBe(true);
  expect(canServe(reg, "dutch-oven", "bowl")).toBe(false);
  expect(canServe(reg, "pot", "dutch-oven")).toBe(false);
});
