// Synthetic exercise for ADR-013 §9. No CookEvent reader or publication path.
import { compareCodeUnits } from "@honestonions/engines/core";
import { Implementation, formatRational, rat } from "@honestonions/recipe-schema";
import * as z from "zod";

// Implementations and their stable nodes use the same format ID schema.
const Timing = z.object({
  implementationId: Implementation.shape.id,
  nodeId: Implementation.shape.id,
  contributorId: z.string().trim().min(1),
  durationSeconds: z.int().nonnegative(),
});

type SyntheticTimingSample = z.infer<typeof Timing> & {
  consent?: boolean;
  publicRecipe?: boolean;
};

interface TimingRow {
  implementationId: string;
  nodeId: string;
  contributorCount: number;
  meanSeconds: string;
}

/** Summarize opted-in synthetic timings for public nodes at a caller-supplied contributor threshold. */
export function prototypeTimingExport(samples: readonly SyntheticTimingSample[], threshold: number) {
  // A singleton would expose an individual duration.
  z.int().min(2).parse(threshold);
  const eligible = samples
    .filter((sample) => sample.consent === true && sample.publicRecipe === true)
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
  rows.sort((a, b) => compareCodeUnits(a.implementationId, b.implementationId) || compareCodeUnits(a.nodeId, b.nodeId));
  return { version: 1 as const, rows };
}
