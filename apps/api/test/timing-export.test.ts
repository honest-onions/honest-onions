import { describe, expect, it } from "vitest";
import { prototypeTimingExport } from "../src/timing-export.ts";

function sample(contributorId: string, durationSeconds: number, implementationId = "impl-a", nodeId = "mix") {
  return { implementationId, nodeId, contributorId, durationSeconds, consent: true, publicRecipe: true };
}

describe("synthetic timing export v1", () => {
  it("suppresses k − 1 distinct contributors and includes k and k + 1", () => {
    const samples = [sample("a", 10), sample("b", 20), sample("c", 30), sample("d", 40)];
    const key = { implementationId: "impl-a", nodeId: "mix" };
    expect(prototypeTimingExport(samples.slice(0, 2), 3).rows).toEqual([]);
    expect(prototypeTimingExport(samples.slice(0, 3), 3).rows).toEqual([
      { ...key, contributorCount: 3, meanSeconds: "20" },
    ]);
    expect(prototypeTimingExport(samples, 3).rows).toEqual([{ ...key, contributorCount: 4, meanSeconds: "25" }]);
    expect(prototypeTimingExport(samples, 5).rows).toEqual([]);
  });

  it("counts a contributor once across repeats and Versions of the same stable node", () => {
    const repeats = [10, 20, 30].map((seconds, version) => ({ ...sample("a", seconds), version }));
    expect(prototypeTimingExport(repeats, 2).rows).toEqual([]);
    const samples = [...repeats, sample("b", 42)];
    expect(prototypeTimingExport(samples, 3).rows).toEqual([]);
    expect(prototypeTimingExport(samples, 2).rows).toEqual([
      { implementationId: "impl-a", nodeId: "mix", contributorCount: 2, meanSeconds: "51/2" },
    ]);
  });

  it("excludes private and unconsented observations from both eligibility and the mean", () => {
    const excluded = [
      { ...sample("b", 900), consent: false },
      { ...sample("c", 800), publicRecipe: false },
      { implementationId: "impl-a", nodeId: "mix", contributorId: "d", durationSeconds: 700, publicRecipe: true },
      { implementationId: "impl-a", nodeId: "mix", contributorId: "e", durationSeconds: 600, consent: true },
    ];
    expect(prototypeTimingExport([sample("a", 10), ...excluded], 2).rows).toEqual([]);
    const allowed = [sample("a", 10), sample("b", 20)];
    expect(prototypeTimingExport([...allowed, ...excluded], 2)).toEqual(prototypeTimingExport(allowed, 2));
  });

  it("thresholds each Implementation and node independently and orders both keys regardless of input order", () => {
    const samples = [
      sample("a", 12, "impl-b", "mix"),
      sample("a", 40, "impl-a", "rest"),
      sample("b", 30, "impl-a", "mix"),
      sample("b", 14, "impl-b", "mix"),
      sample("b", 50, "impl-a", "rest"),
      sample("a", 10, "impl-a", "mix"),
      sample("c", 60, "impl-b", "rest"),
    ];
    const result = prototypeTimingExport(samples, 2);
    expect(result.rows).toEqual([
      { implementationId: "impl-a", nodeId: "mix", contributorCount: 2, meanSeconds: "20" },
      { implementationId: "impl-a", nodeId: "rest", contributorCount: 2, meanSeconds: "45" },
      { implementationId: "impl-b", nodeId: "mix", contributorCount: 2, meanSeconds: "13" },
    ]);
    expect(JSON.stringify(prototypeTimingExport(samples.toReversed(), 2))).toBe(JSON.stringify(result));
  });

  it("emits only the version and aggregate fields even when observations carry private metadata", () => {
    const samples = [sample("contributor-a", 11), sample("contributor-b", 29)].map((timing) => ({
      ...timing,
      householdId: "synthetic-household",
      at: "2000-01-01T12:34:56Z",
      recipe: { title: "synthetic-private-title", notes: "synthetic-private-notes" },
    }));
    const result = prototypeTimingExport(samples, 2);
    expect(Object.keys(result)).toEqual(["version", "rows"]);
    expect(Object.keys(result.rows[0]!)).toEqual(["implementationId", "nodeId", "contributorCount", "meanSeconds"]);
    expect(result).toStrictEqual({
      version: 1,
      rows: [{ implementationId: "impl-a", nodeId: "mix", contributorCount: 2, meanSeconds: "20" }],
    });
  });

  it.each([0, 1, 1.5, NaN, Infinity])("rejects an unsafe threshold of %s", (threshold) => {
    expect(() => prototypeTimingExport([sample("a", 10)], threshold)).toThrow();
  });
});
