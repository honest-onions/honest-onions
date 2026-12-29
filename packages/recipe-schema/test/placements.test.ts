import { describe, expect, it } from "vitest";
import { Placement } from "../src/index.ts";

describe("one occurrence on the plate", () => {
  const powder = { id: "portion", subject: { from: "grind.fine" } };
  const spoon = { id: "spoon", subject: { slot: "spoons" } };

  it.each([1, 12, "center", "perimeter"])("accepts vessel position %s", (position) => {
    const value = { ...powder, at: { vessel: "bowl", position } };
    expect(Placement.parse(value)).toEqual(value);
  });

  it.each(["atop", "beside", "underneath"])("accepts equipment %s an unpositioned component", (relation) => {
    expect(Placement.parse(powder)).toEqual(powder);
    const value = { ...spoon, at: { relation, target: "portion" } };
    expect(Placement.parse(value)).toEqual(value);
  });

  it.each([0, 13, 1.5, "10", "left"])("rejects position %s", (position) => {
    expect(Placement.safeParse({ ...powder, at: { vessel: "bowl", position } }).success).toBe(false);
  });

  it.each([
    { ...powder, subject: { from: "grind", slot: "bowl" } },
    { ...powder, subject: { from: "grind.fine.extra" } },
    { ...powder, at: { position: 10 } },
    { ...spoon, at: { relation: "atop" } },
    { ...spoon, at: { target: "portion", relation: "around" } },
    { ...spoon, at: { target: "portion", relation: "atop", position: 4 } },
  ])("rejects incomplete or ambiguous placement %j", (value) => {
    expect(Placement.safeParse(value).success).toBe(false);
  });
});
