import { convertQuantity, parseQuantity } from "@honestonions/recipe-schema";
import { expect, it } from "vitest";

it.each([
  { qty: "0 {pinch}", equals: "1 [tsp_us]" },
  { qty: "1 {pinch}", equals: "0 [tsp_us]" },
])("skips the unusable fact $qty = $equals in both directions", (invalid) => {
  const pinches = parseQuantity("4 {pinch}");
  const spoon = parseQuantity("1 [tsp_us]");
  expect(convertQuantity(pinches, spoon, [invalid])).toBeUndefined();
  expect(convertQuantity(spoon, pinches, [invalid])).toBeUndefined();
  const valid = { qty: "1 {pinch}", equals: "1/16 [tsp_us]" };
  expect(convertQuantity(pinches, spoon, [invalid, valid])).toEqual(parseQuantity("~1/4 [tsp_us]"));
});
