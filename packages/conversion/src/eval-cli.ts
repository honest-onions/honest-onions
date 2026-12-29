// `pnpm --filter @honestonions/conversion eval [--corpus yamakata-r-100] [--gold <dir>]`: scores each current
// conversion in research/data/conversions/ and prints a markdown table, a column per model and prompt version.
// Gold is the corpus's flow graphs, or with --gold a directory of hand-converted bundles of the corpus's
// recipes (one each, its Implementation id the title's slug). --gold-run pairs private sources and bundles
// by manifest id and scores only their own cache. No model calls or recipe text in the output.
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { flowGraph, type CorpusRecipe } from "@honestonions/corpora";
import { Bundle, parseStrictJson } from "@honestonions/recipe-schema";
import * as z from "zod";
import { conversionEntry, corpusSource } from "./cache.ts";
import { bundleGraph, score, type ScoredGraph } from "./eval.ts";
import { checkGoldFile, readGoldJson, readGoldRun } from "./gold-run.ts";
import { resultsTable, type EvalRecord, type EvalRun } from "./report.ts";
import { reviewGold } from "./review-gold.ts";
import { slug } from "./source.ts";

/** Only fixed diagnostics from this CLI may be shown. Parser and engine errors can quote private text. */
class EvalInputError extends Error {}

interface GoldRecipe {
  readonly id: string;
  readonly graph: ScoredGraph;
  readonly privateRun?: boolean;
}

const corpusSchema = z.array(
  corpusSource.extend({
    steps: z.array(z.object({ number: z.number(), text: z.string() })),
    entities: z.array(z.object({ id: z.string(), tag: z.string(), text: z.string(), step: z.number() })),
    edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string() })),
  }),
);
const conversionSchema = z
  .object({
    bundle: Bundle.optional(),
    failures: z.array(z.object({ stage: z.enum(["build", "infer"]), problems: z.array(z.string().min(1)).min(1) })),
    calls: z.int().positive(),
    costUsd: z.number().nonnegative(),
    seconds: z.number().nonnegative().optional(),
  })
  .refine(({ bundle, failures, calls }) => {
    // Analysis costs one call. A failed build never reaches inference. Failed inference keeps the draft.
    const infer = failures.findIndex((f) => f.stage === "infer");
    if (bundle === undefined) return failures.length > 0 && infer < 0 && calls >= 1 + failures.length;
    if (infer >= 0 && failures.slice(infer).some((f) => f.stage === "build")) return false;
    // One successful build, and at least one inference call even if no failure was recorded.
    return calls >= 2 + failures.length + (infer < 0 ? 1 : 0);
  });

/** The corpus's gold graph, with its step numbers as the positions that provenance cites. */
function corpusGold(recipe: CorpusRecipe): ScoredGraph {
  const graph = flowGraph(recipe);
  const node = ({ id, text, step }: { id: string; text: string; step: number }) => ({
    id,
    text,
    steps: [recipe.steps.findIndex((s) => s.number === step) + 1],
  });
  return { ingredients: graph.ingredients.map(node), ops: graph.ops.map(node), edges: graph.edges };
}

/** The hand-converted gold graphs, by Implementation id. */
async function handGold(directory: string): Promise<Map<string, ScoredGraph>> {
  const byId = new Map<string, ScoredGraph>();
  for (const file of readdirSync(directory).filter((f) => f.endsWith(".json"))) {
    const bundle = Bundle.parse(parseStrictJson(await readFile(`${directory}/${file}`, "utf8")));
    const [impl] = bundle.implementations;
    if (impl === undefined || bundle.implementations.length !== 1 || byId.has(impl.id)) {
      throw new EvalInputError("Expected one Implementation per gold file and a distinct id for each.");
    }
    byId.set(impl.id, bundleGraph(bundle));
  }
  return byId;
}

/** Hand gold names a recipe by the source id assigned to its Implementation. */
async function goldGraphs(data: string, corpusName: string, goldDirectory?: string) {
  let corpus: z.infer<typeof corpusSchema>;
  try {
    const json = await readFile(join(data, "normalized", corpusName + ".json"), "utf8");
    corpus = corpusSchema.parse(JSON.parse(json));
  } catch {
    throw new EvalInputError("Cannot load the normalized corpus. Check --corpus and the normalized JSON file.");
  }
  let hand: Map<string, ScoredGraph> | undefined;
  if (goldDirectory !== undefined) {
    try {
      hand = await handGold(goldDirectory);
    } catch (error) {
      if (error instanceof EvalInputError) throw error;
      throw new EvalInputError(
        "Cannot load hand-converted gold. Check --gold and the recipe bundles in that directory.",
      );
    }
  }
  const byFile = new Map<string, GoldRecipe>();
  const matched = new Set<string>();
  for (const recipe of corpus) {
    const { source, file } = conversionEntry(recipe);
    const graph = hand === undefined ? corpusGold({ ...recipe, url: recipe.url }) : hand.get(source.id);
    if (graph === undefined) continue;
    if (byFile.has(file) || (hand !== undefined && matched.has(source.id))) {
      throw new EvalInputError("Multiple corpus recipes match the same gold recipe.");
    }
    matched.add(source.id);
    byFile.set(file, { id: source.id, graph });
  }
  return { byFile, expected: hand?.size ?? byFile.size };
}

function directories(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Keep even failures during expansion and scoring local to this file. Report only the unusable count. */
async function cachedRecord(path: string, gold: GoldRecipe): Promise<EvalRecord | undefined> {
  try {
    if (gold.privateRun && !checkGoldFile(path)) return undefined;
    const conversion = conversionSchema.parse(JSON.parse(await readFile(path, "utf8")));
    const { bundle } = conversion;
    if (bundle !== undefined && (bundle.implementations.length !== 1 || bundle.implementations[0]?.id !== gold.id)) {
      return undefined;
    }
    return {
      valid: bundle !== undefined,
      firstTry: bundle !== undefined && conversion.failures.length === 0,
      calls: conversion.calls,
      costUsd: conversion.costUsd,
      seconds: conversion.seconds,
      score: bundle === undefined ? undefined : score(gold.graph, bundle),
    };
  } catch {
    return undefined;
  }
}

/** Score one normalized corpus against the local conversion cache, without any model calls. */
export async function evaluationReport(data: string, corpusName: string, goldDirectory?: string): Promise<string> {
  const { byFile, expected } = await goldGraphs(data, corpusName, goldDirectory);
  return report(join(data, "conversions"), byFile, expected);
}

/** Only the operator's separate L2 files can supply gold. Do not score a cached draft against itself. */
async function goldRunReport(path: string): Promise<string> {
  const { root, entries, cache } = readGoldRun(path);
  const byFile = new Map<string, GoldRecipe>();
  for (const { source, file } of entries) {
    try {
      const raw = readGoldJson(root, source.id + ".json");
      if (reviewGold(source.id, source, raw).status === "invalid") throw new Error();
      byFile.set(file, { id: source.id, graph: bundleGraph(Bundle.parse(raw)), privateRun: true });
    } catch {
      throw new EvalInputError(`Check ${source.id}.json with review-gold before scoring this run.`);
    }
  }
  return report(cache, byFile, entries.length);
}

async function report(root: string, byFile: ReadonlyMap<string, GoldRecipe>, expected: number): Promise<string> {
  const runs: EvalRun[] = [];
  // Only directory names the conversion writer can produce may appear in the report.
  for (const model of existsSync(root) ? directories(root) : []) {
    if (model !== slug(model)) continue;
    for (const prompt of directories(join(root, model))) {
      if (!/^prompt-[1-9][0-9]*$/.test(prompt)) continue;
      const directory = join(root, model, prompt);
      const records: EvalRecord[] = [];
      let unusable = 0;
      for (const file of readdirSync(directory).sort()) {
        const gold = byFile.get(file);
        if (gold === undefined) continue;
        const record = await cachedRecord(join(directory, file), gold);
        if (record === undefined) unusable++;
        else records.push(record);
      }
      runs.push({ name: `${model}, ${prompt}`, records, unusable });
    }
  }
  return runs.length === 0
    ? `No conversions to score for ${expected} gold ${expected === 1 ? "recipe" : "recipes"}.`
    : resultsTable(runs, expected);
}

if (import.meta.main) {
  try {
    const data = fileURLToPath(new URL("../../../research/data/", import.meta.url));
    const { values } = parseArgs({
      args: process.argv.slice(2).filter((arg) => arg !== "--"),
      options: { corpus: { type: "string" }, gold: { type: "string" }, "gold-run": { type: "string" } },
    });
    const run = values["gold-run"];
    if (run !== undefined && (values.corpus !== undefined || values.gold !== undefined)) {
      throw new EvalInputError("Use --gold-run on its own without --corpus or --gold.");
    }
    const output =
      run === undefined
        ? await evaluationReport(data, values.corpus ?? "yamakata-r-100", values.gold)
        : await goldRunReport(run);
    process.stdout.write(output + "\n");
  } catch (error) {
    const message =
      error instanceof EvalInputError
        ? error.message
        : "Evaluation failed. Check the conversion cache and run eval [--corpus <name>] [--gold <directory>] or eval --gold-run <directory>.";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
