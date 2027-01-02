import { Bundle, canonicalJson } from "@honestonions/recipe-schema";
import * as z from "zod";
import { EmptyReplyError, runPipeline, type ConvertOptions } from "./pipeline.ts";
import { sourceRef, type ConversionSource } from "./source.ts";
import { validateConversion } from "./validate.ts";

const usage = z.strictObject({
  calls: z.int().nonnegative(),
  repairs: z.int().nonnegative(),
  costUsd: z.number().nonnegative(),
  seconds: z.number().nonnegative().optional(),
});

const evidence = z.strictObject({
  build: usage,
  inference: usage,
  outcome: z.enum(["failed", "skipped", "fallback", "unchanged", "changed"]),
  built: Bundle.optional(),
  inferred: Bundle.optional(),
});
export type Evidence = z.infer<typeof evidence>;

function changed(a: Bundle, b: Bundle) {
  return canonicalJson(a) !== canonicalJson(b);
}

/** One build per source and variant. Record inference increments, never bill the shared prefix twice. */
export async function observe(
  source: ConversionSource,
  options: ConvertOptions,
  hints: string,
  infer: boolean,
  now = () => performance.now(),
): Promise<Evidence> {
  const start = now();
  const counters = () => ({ calls: 0, repairs: 0, costUsd: 0, seconds: 0 });
  const build = counters();
  const inference = counters();
  let current = build;
  let built: Bundle | undefined;
  let inferred: Bundle | undefined;
  let split = start;
  try {
    await runPipeline(
      source,
      {
        ...options,
        complete: async (messages) => {
          const reply = await options.complete(messages);
          current.calls++;
          current.costUsd += reply.costUsd;
          return reply;
        },
      },
      {
        hints,
        infer,
        attempt(repair) {
          if (repair) current.repairs++;
        },
        built(bundle) {
          built = bundle;
          split = now();
          build.seconds = (split - start) / 1000;
          current = inference;
        },
        inferred(bundle) {
          inferred = bundle;
        },
      },
    );
    if (built) {
      if (infer) inference.seconds = (now() - split) / 1000;
      if (inferred)
        return { build, inference, built, inferred, outcome: changed(built, inferred) ? "changed" : "unchanged" };
      return { build, inference, built, outcome: infer ? "fallback" : "skipped" };
    }
  } catch (error) {
    // Two empty replies at analysis/build still cost money. Transport and spend failures must stop the run.
    if (!(error instanceof EmptyReplyError)) throw error;
  }
  build.seconds = (now() - start) / 1000;
  return { build, inference, outcome: "failed" };
}

export function checkedEvidence(
  raw: unknown,
  source: ConversionSource,
  settings: { infer: boolean; maxRepairs: number },
) {
  const data = evidence.parse(raw);
  const { built, inferred, build, inference, outcome } = data;
  const expected = !built
    ? "failed"
    : !settings.infer
      ? "skipped"
      : !inferred
        ? "fallback"
        : changed(built, inferred)
          ? "changed"
          : "unchanged";
  const attempted = !!built && settings.infer;
  if (
    expected !== outcome ||
    (inferred && !attempted) ||
    build.calls < 2 + build.repairs ||
    build.calls > 2 * (2 + build.repairs) ||
    build.repairs > settings.maxRepairs ||
    inference.repairs > settings.maxRepairs ||
    // Before exhausting repairs, only two empty replies can end a stage early.
    // Analysis itself can fail on two empty replies before any build attempt.
    (outcome === "failed" &&
      build.repairs > 0 &&
      build.repairs < settings.maxRepairs &&
      build.calls === 2 + build.repairs) ||
    (outcome === "fallback" && inference.repairs < settings.maxRepairs && inference.calls === 1 + inference.repairs) ||
    (attempted
      ? inference.calls < 1 + inference.repairs || inference.calls > 2 * (1 + inference.repairs)
      : inference.calls || inference.costUsd || inference.repairs || inference.seconds)
  )
    throw new Error("Inconsistent conversion stages.");
  for (const bundle of [built, inferred]) {
    if (!bundle) continue;
    const result = validateConversion(bundle, source);
    if (
      !result.ok ||
      result.impl.id !== source.id ||
      result.impl.maturity !== "L2" ||
      !bundle.sources?.some((s) => s["id"] === sourceRef(source))
    )
      throw new Error("Invalid saved conversion.");
  }
  return data;
}
