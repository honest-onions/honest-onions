import { readFileSync } from "node:fs";
import { parseStrictJson } from "@honestonions/recipe-schema";
import { describe, expect, it } from "vitest";
import { parseTimingExport, prototypeTimingExport, timingExportJsonSchema } from "../src/timing-export.ts";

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

  it.each(["consent", "publicRecipe"])("requires an explicit %s flag on the observation", (flag) => {
    const inherited = sample("b", 90);
    Reflect.deleteProperty(inherited, flag);
    Object.setPrototypeOf(inherited, { [flag]: true });
    expect(prototypeTimingExport([sample("a", 10), inherited], 2).rows).toEqual([]);
    Reflect.set(inherited, flag, "true");
    expect(prototypeTimingExport([sample("a", 10), inherited], 2).rows).toEqual([]);
  });

  it("trims contributor IDs before counting and refuses a blank identity", () => {
    const repeats = [sample("a", 10), sample(" a ", 15)];
    expect(prototypeTimingExport(repeats, 2).rows).toEqual([]);
    expect(() => prototypeTimingExport([...repeats, sample("  ", 20)], 2)).toThrow();
  });

  it("keeps the exact mean when the sum exceeds the safe integer range", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const result = prototypeTimingExport([sample("a", max), sample("b", max - 1)], 2);
    expect(result.rows[0]?.meanSeconds).toBe("18014398509481981/2");
    expect(parseTimingExport(JSON.stringify(result), 2)).toStrictEqual(result);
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

  it.each([0, 1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects an unsafe threshold of %s", (threshold) => {
    expect(() => prototypeTimingExport([sample("a", 10)], threshold)).toThrow();
    expect(() => parseTimingExport('{"version":1,"rows":[]}', threshold)).toThrow();
  });
});

describe("timing export v1 interop", () => {
  const example = readFileSync(new URL("../timing-export/example.json", import.meta.url), "utf8");

  it("keeps the draft 2020-12 schema in sync with the aggregate fields", () => {
    const schema = readFileSync(new URL("../timing-export/timing-export-1.schema.json", import.meta.url), "utf8");
    expect(parseStrictJson(schema)).toStrictEqual(timingExportJsonSchema());
  });

  it("reproduces the synthetic example at k = 3 and rejects it at k = 4", () => {
    const samples = ["a", "b", "c"].flatMap((id) => [
      sample(id, 0, "demo-b"),
      sample(id, 60, "demo-a", "rest"),
      sample(id, 12, "demo-a"),
    ]);
    samples.push(sample("a", 22, "demo-a"), sample("a", 90, "demo-b", "rest"));
    const result = prototypeTimingExport(samples, 3);
    expect(result).toStrictEqual(parseStrictJson(example));
    expect(parseTimingExport(example, 3)).toStrictEqual(result);
    expect(() => parseTimingExport(example, 4)).toThrow();
    expect(parseTimingExport(JSON.stringify(prototypeTimingExport(samples, 4)), 4)).toStrictEqual({
      version: 1,
      rows: [],
    });
  });

  const row = { implementationId: "demo-a", nodeId: "mix", contributorCount: 3, meanSeconds: "29/2" };
  const encode = (...rows: unknown[]) => JSON.stringify({ version: 1, rows });

  it.each([
    ["unknown version", '{"version":2,"rows":[]}'],
    ["duplicate member", '{"version":1,"rows":[],"rows":[]}'],
    ["decimal token", '{"version":1.0,"rows":[]}'],
    ["threshold override", '{"version":1,"rows":[],"threshold":2}'],
    ["household metadata", '{"version":1,"rows":[],"householdId":"private"}'],
    ["contributor identity", encode({ ...row, contributorId: "a" })],
    ["individual duration", encode({ ...row, elapsedMs: 9000 })],
    ["missing mean", encode({ ...row, meanSeconds: undefined })],
    ["private step path", encode({ ...row, nodeId: "child/mix" })],
    ["invalid Implementation ID", encode({ ...row, implementationId: "Demo" })],
    ["singleton", encode({ ...row, contributorCount: 1 })],
    ["fractional count", encode({ ...row, contributorCount: 2.5 })],
    ["duplicate key with different means", encode(row, { ...row, meanSeconds: "31" })],
    ["out-of-order nodes", encode({ ...row, nodeId: "rest" }, row)],
    ["out-of-order Implementations", encode({ ...row, implementationId: "demo-b" }, row)],
  ])("rejects the whole document for %s", (_, text) => {
    expect(() => parseTimingExport(text, 2)).toThrow();
  });

  it.each([1, "-1", "01", "0/2", "2/4", "5/1", "4/0", "1.5", "5 s", "9007199254740992"])(
    "rejects a malformed or impossible mean %j",
    (meanSeconds) => {
      expect(() => parseTimingExport(encode({ ...row, meanSeconds }), 2)).toThrow();
    },
  );
});
