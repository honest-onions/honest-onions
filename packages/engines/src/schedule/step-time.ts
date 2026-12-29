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

  // The median resists interruptions. Bound each ratio to half through twice the prior
  // so even one or two observations cannot give an interruption unbounded influence.
  const ratios = samples.map((value) => {
    checkDuration(value, sampleUnit);
    const seconds = sampleUnit === "milliseconds" ? value / 1000 : value;
    return Math.max(0.5, Math.min(2, seconds / priorSeconds));
  });
  ratios.sort((a, b) => a - b);
  const n = ratios.length;
  const lower = ratios[Math.floor((n - 1) / 2)];
  const upper = ratios[Math.floor(n / 2)];
  if (lower === undefined || upper === undefined) throw new Error("Missing middle step time");
  const median = (lower + upper) / 2;
  const multiplier = (PRIOR_WEIGHT + n * median) / (PRIOR_WEIGHT + n);
  return { seconds: Math.round(priorSeconds * multiplier), multiplier };
}
