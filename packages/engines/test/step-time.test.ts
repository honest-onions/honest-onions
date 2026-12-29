import { describe, expect, it } from "vitest";
import { estimateStepTime } from "../src/schedule/index.ts";

describe("personal step time (#657)", () => {
  const prior = 120;

  it("returns the unchanged commons estimate without history", () => {
    expect(estimateStepTime(prior, [])).toStrictEqual({ seconds: prior, multiplier: 1 });
  });

  it("moves from the prior toward the observed 0.75 duration ratio as evidence grows", () => {
    expect(estimateStepTime(prior, [90]).multiplier).toBeCloseTo(0.95);
    expect(estimateStepTime(prior, [90, 90, 90, 90]).multiplier).toBe(0.875);
    expect(estimateStepTime(prior, Array<number>(12).fill(90)).multiplier).toBe(0.8125);
  });

  it("uses the two middle times for even histories and returns only the private estimate", () => {
    const history = Object.freeze([180, 144]);
    expect(estimateStepTime(prior, history)).toStrictEqual({ seconds: 134, multiplier: 134 / 120 });
  });

  it("accepts whole milliseconds without rounding each observed duration to seconds", () => {
    expect(estimateStepTime(prior, [90_000], "milliseconds")).toStrictEqual(estimateStepTime(prior, [90]));
    expect(estimateStepTime(prior, [90_500], "milliseconds").multiplier).toBeCloseTo(114.1 / prior, 8);
    expect(() => estimateStepTime(prior, [90.5], "milliseconds")).toThrow(RangeError);
    expect(() => estimateStepTime(120.5, [90_000], "milliseconds")).toThrow(RangeError);
  });

  it("rounds an exact half second up, including the median of two timings", () => {
    // (4 × 120 + 62.5) / 5 = 108.5 s.
    expect(estimateStepTime(prior, [62_499], "milliseconds").seconds).toBe(108);
    expect(estimateStepTime(prior, [62_500], "milliseconds").seconds).toBe(109);
    expect(estimateStepTime(prior, [62_501], "milliseconds").seconds).toBe(109);
    // (4 × 120 + 60 + 63) / 6 = 100.5 s.
    expect(estimateStepTime(prior, [60, 63]).seconds).toBe(101);
  });

  it("rounds precisely with large safe integer durations", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(estimateStepTime(max, [max - 3]).seconds).toBe(max - 1);
    expect(estimateStepTime(max, [max - 2]).seconds).toBe(max);
    // Even a maximum millisecond interval is below half of this prior.
    expect(estimateStepTime(max, [max], "milliseconds").seconds).toBe(8_106_479_329_266_892);
  });

  it("bounds the effect of a lone interruption or implausibly short timing", () => {
    expect(estimateStepTime(prior, [3600]).seconds).toBe(144);
    expect(estimateStepTime(prior, [1]).seconds).toBe(108);
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid seconds (%s) without echoing history", (invalid) => {
    expect(() => estimateStepTime(invalid, [])).toThrow(RangeError);
    expect(() => estimateStepTime(prior, [invalid])).toThrow(RangeError);
  });

  // Synthetic repeats of one step. Fit on history only and score both forecasts on the same later runs.
  const heldOut = [86, 91, 93];
  function meanAbsoluteError(seconds: number): number {
    return heldOut.reduce((sum, actual) => sum + Math.abs(seconds - actual), 0) / heldOut.length;
  }

  it.each([
    { scenario: "no history", history: [], mae: 30 },
    { scenario: "consistently faster", history: [84, 90, 90, 96], mae: 15 },
    { scenario: "one long interruption", history: [84, 90, 90, 3600], mae: 15 },
    { scenario: "sparse history", history: [90], mae: 24 },
  ])("$scenario gives $mae s held-out mean absolute error against 30 s for the prior", ({ history, mae }) => {
    const estimate = estimateStepTime(prior, history);
    expect(meanAbsoluteError(prior)).toBe(30);
    expect(meanAbsoluteError(estimate.seconds)).toBe(mae);
  });
});
