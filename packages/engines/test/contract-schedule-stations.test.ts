import { equipmentId, productId, techniqueId } from "./references.ts";
import { describe, expect, it } from "vitest";
import { stationDataOf } from "../src/schedule/index.ts";

const stove = { id: "stove", equipment: [equipmentId("skillet"), equipmentId("burner")] };
const counter = { id: "counter", equipment: [equipmentId("chef-knife"), equipmentId("bowl")] };
const valid = {
  stations: [stove, counter],
  move: "10 s",
  wash: "20 s",
  raw_products: [productId("fish"), productId("egg")],
  tethered_techniques: [techniqueId("temper"), techniqueId("caramelize")],
};

describe("stationDataOf", () => {
  it("preserves station and equipment order and maps raw Products and tethered techniques", () => {
    expect(stationDataOf(valid)).toEqual({
      stations: [
        { id: "stove", equipment: [equipmentId("skillet"), equipmentId("burner")] },
        { id: "counter", equipment: [equipmentId("chef-knife"), equipmentId("bowl")] },
      ],
      move: "10 s",
      wash: "20 s",
      rawProducts: [productId("fish"), productId("egg")],
      tetheredTechniques: [techniqueId("temper"), techniqueId("caramelize")],
    });
  });

  it.each([
    {
      field: "second station",
      change: { stations: [stove, null] },
      error: /^stations: each station must be an object$/,
    },
    {
      field: "second station id",
      change: { stations: [stove, { ...counter, id: 7 }] },
      error: /^stations: id must be a string$/,
    },
    {
      field: "second equipment item at the second station",
      change: { stations: [stove, { ...counter, equipment: [equipmentId("chef-knife"), 7] }] },
      error: /^stations: station equipment must be a list of strings$/,
    },
    {
      field: "second raw Product",
      change: { raw_products: [productId("fish"), 7] },
      error: /^stations: raw_products must be a list of strings$/,
    },
    {
      field: "second tethered technique",
      change: { tethered_techniques: [techniqueId("temper"), 7] },
      error: /^stations: tethered_techniques must be a list of strings$/,
    },
    { field: "move time", change: { move: 10 }, error: /^stations: move must be a string$/ },
    { field: "wash time", change: { wash: 20 }, error: /^stations: wash must be a string$/ },
  ])("rejects an invalid $field", ({ change, error }) => {
    expect(() => stationDataOf({ ...valid, ...change })).toThrow(error);
  });
});
