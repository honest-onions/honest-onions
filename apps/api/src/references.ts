import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { buildEquipmentRegistry, referenceLabels, resolveEquipment } from "@honestonions/engines/core";
import { stationDataOf } from "@honestonions/engines/schedule";
import { EquipmentSnapshot, EquipmentTypes } from "@honestonions/recipe-schema";
import { loadLexicon } from "@honestonions/techniques";

// A JSON `import` does not typecheck here, so the files are read from the package by path.
const require = createRequire(import.meta.url);
const readReference = (path: string): unknown =>
  JSON.parse(readFileSync(require.resolve(`@honestonions/reference-data/${path}`), "utf8"));
export const registry = buildEquipmentRegistry(
  EquipmentTypes.parse(readReference("equipment-types.json")).equipment_types,
);
// Default for households without a profile and for replanning Cooks that predate equipment snapshots.
export const kitchenTemplate = EquipmentSnapshot.parse(readReference("kitchens/typical-us-apartment.json"));
export const kitchen = resolveEquipment(kitchenTemplate, registry);
// The Technique lexicon the scheduler takes an intermittent step's polling defaults from.
export const lexicon = loadLexicon();
// The station data the scheduler takes moves and hand-washes from.
export const stations = stationDataOf(readReference("stations.json"));

export const labels = referenceLabels(lexicon, registry);
