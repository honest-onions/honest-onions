// Synthetic exercise for ADR-013 §9. No CookEvent reader or publication path.
import { compareCodeUnits } from "@honestonions/engines/core";
import { Implementation, cmp, formatRational, parseRational, parseStrictJson, rat } from "@honestonions/recipe-schema";
import * as z from "zod";

// Implementations and their stable nodes use the same format ID schema.
const timingKey = {
  implementationId: Implementation.shape.id,
  nodeId: Implementation.shape.id,
};

const Timing = z.object({
  ...timingKey,
  contributorId: z.string().trim().min(1),
  durationSeconds: z.int().nonnegative(),
});

type SyntheticTimingSample = z.infer<typeof Timing> & {
  consent?: boolean;
  publicRecipe?: boolean;
};

// The mean of nonnegative safe integers stays in that range, even when its
// numerator exceeds it. parseRational also checks that the fraction is reduced.
function isMeanSeconds(value: string): boolean {
  try {
    return cmp(parseRational(value), rat(Number.MAX_SAFE_INTEGER)) <= 0;
  } catch {
    return false;
  }
}

// A singleton would expose an individual duration.
const ContributorCount = z.int().min(2);
const TimingRow = z.strictObject({
  ...timingKey,
  contributorCount: ContributorCount,
  meanSeconds: z.string().refine(isMeanSeconds, "expected a canonical mean in seconds").meta({
    pattern: "^(?:0|[1-9][0-9]*(?:/(?:[2-9]|[1-9][0-9]+))?)$",
  }),
});
type TimingRow = z.infer<typeof TimingRow>;

function compareRows(a: TimingRow, b: TimingRow): number {
  return compareCodeUnits(a.implementationId, b.implementationId) || compareCodeUnits(a.nodeId, b.nodeId);
}

const TimingExportV1 = z.strictObject({
  version: z.literal(1),
  rows: z.array(TimingRow).refine(
    (rows) =>
      rows.every((row, i) => {
        const previous = rows[i - 1];
        return previous === undefined || compareRows(previous, row) < 0;
      }),
    "expected unique rows in Implementation and node order",
  ),
});

/** The portable shape for synthetic aggregates. See timing-export/README.md for reader checks. */
export function timingExportJsonSchema() {
  return {
    ...z.toJSONSchema(TimingExportV1),
    title: "Honest Onions synthetic timing export v1",
    $comment:
      "Also check strict JSON, sorted unique keys, reduced means within range and the caller's contributor threshold.",
  };
}

function timingExportSchema(threshold: number) {
  ContributorCount.parse(threshold);
  return TimingExportV1.refine(
    ({ rows }) => rows.every((row) => row.contributorCount >= threshold),
    "row below contributor threshold",
  );
}

/** Read a complete synthetic v1 document at an independently supplied contributor threshold. */
export function parseTimingExport(text: string, threshold: number) {
  return timingExportSchema(threshold).parse(parseStrictJson(text));
}

/** Summarize opted-in synthetic timings for public nodes at a caller-supplied contributor threshold. */
export function prototypeTimingExport(samples: readonly SyntheticTimingSample[], threshold: number) {
  const schema = timingExportSchema(threshold);
  const eligible = samples
    .filter(
      (sample) =>
        Object.hasOwn(sample, "consent") &&
        sample.consent === true &&
        Object.hasOwn(sample, "publicRecipe") &&
        sample.publicRecipe === true,
    )
    .map((sample) => Timing.parse(sample));

  const rows: TimingRow[] = [];
  for (const [implementationId, timings] of Map.groupBy(eligible, (sample) => sample.implementationId)) {
    for (const [nodeId, group] of Map.groupBy(timings, (sample) => sample.nodeId)) {
      const contributorCount = new Set(group.map((sample) => sample.contributorId)).size;
      if (contributorCount < threshold) continue;

      // Repeats contribute to the sample mean but count once toward the threshold.
      const total = group.reduce((sum, sample) => sum + BigInt(sample.durationSeconds), 0n);
      rows.push({ implementationId, nodeId, contributorCount, meanSeconds: formatRational(rat(total, group.length)) });
    }
  }
  return schema.parse({ version: 1, rows: rows.sort(compareRows) });
}
