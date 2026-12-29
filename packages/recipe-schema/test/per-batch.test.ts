import { describe, expect, it } from "vitest";
import { localReferenceId, Node } from "../src/index.ts";

const liner = {
  id: "liner",
  kind: "input",
  product: localReferenceId("p", "liner"),
  qty: "1 {liner}",
  scaling: "fixed",
};

describe("consumables per equipment batch", () => {
  it.each([
    {},
    { per_batch: "box" },
    { per_batch: "box", qty: "~1-2 {liner}" },
    { per_batch: "box", qty: ">=1 {liner}" },
    { per_batch: "box", qty: "2 cm" },
    { per_batch: "box", qty: "~1/2 [cup_us]" },
    { per_batch: "box", qty: "3 g" },
    { qty: "1 {liner} + 1/2 {liner}" },
    { ratio_group: "pair" },
  ])("preserves %j without adding defaults", (fields) => {
    const node = { ...liner, ...fields };
    expect(Node.parse(node)).toStrictEqual(node);
  });

  it.each([
    { per_batch: "" },
    { per_batch: true },
    { qty: undefined },
    { qty: "$amount" },
    { qty: "1 Cel" },
    { qty: "-1 Cel" },
    { qty: "1 min" },
    { qty: "2 %" },
    { qty: "1 {liner} + 1/2 {liner}" },
    { ratio_group: "pair" },
    { qty: "1 per {serving}" },
    { scaling: "linear" },
    { scaling: undefined },
    { open: true },
    { utility: true },
  ])("rejects a per-batch input with %j", (fields) => {
    expect(Node.safeParse({ ...liner, per_batch: "box", ...fields }).success).toBe(false);
  });
});
