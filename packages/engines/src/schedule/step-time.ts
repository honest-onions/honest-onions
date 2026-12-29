import { add, cmp, div, mul, rat, toNumber } from "@honestonions/recipe-schema";

// Model the median duration ratio as approximately normal with variance v/n.
// A normal prior centered at 1 with variance v/4 gives four observations' worth of weight.
const PRIOR_WEIGHT = 4;

function checkDuration(value: number, unit: "seconds" | "milliseconds"): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`Step times must be positive whole ${unit}`);
  }
}

/**
 * Personal duration for one step from its commons prior in seconds and comparable private timings.
 * A multiplier below one means faster. Only the final estimate is rounded to whole seconds.
 * @experimental
 */
export function estimateStepTime(
  priorSeconds: number,
  samples: readonly number[],
  sampleUnit: "seconds" | "milliseconds" = "seconds",
): { readonly seconds: number; readonly multiplier: number } {
  checkDuration(priorSeconds, "seconds");
  if (samples.length === 0) return { seconds: priorSeconds, multiplier: 1 };

  for (const value of samples) checkDuration(value, sampleUnit);
  const sorted = samples.toSorted((a, b) => a - b);
  const n = sorted.length;
  const lower = sorted[Math.floor((n - 1) / 2)];
  const upper = sorted[Math.floor(n / 2)];
  if (lower === undefined || upper === undefined) throw new Error("Missing middle step time");

  // Bounding the ratios preserves order, so only the two middle samples need conversion.
  const prior = rat(priorSeconds);
  const half = rat(1, 2);
  const twice = rat(2);
  function boundedRatio(value: number) {
    const seconds = rat(value, sampleUnit === "milliseconds" ? 1000 : 1);
    const ratio = div(seconds, prior);
    if (cmp(ratio, half) < 0) return half;
    return cmp(ratio, twice) > 0 ? twice : ratio;
  }
  const median = div(add(boundedRatio(lower), boundedRatio(upper)), twice);
  const multiplier = div(add(rat(PRIOR_WEIGHT), mul(rat(n), median)), rat(PRIOR_WEIGHT + n));

  // Round exact positive seconds half up before converting to a JS number.
  const estimate = mul(prior, multiplier);
  const seconds = Number((estimate.n + estimate.d / 2n) / estimate.d);
  return { seconds, multiplier: toNumber(multiplier) };
}
