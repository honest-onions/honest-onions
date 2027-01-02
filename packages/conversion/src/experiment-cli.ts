import { mkdirSync, mkdtempSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { Bundle } from "@honestonions/recipe-schema";
import { DATA, fixtureProducts, researchModel } from "./cli-data.ts";
import { EXAMPLE_BUNDLE, EXAMPLE_SOURCE } from "./example.ts";
import { execute, planExperiment } from "./experiment.ts";
import { writeReview } from "./experiment-review.ts";
import { privateDirectory, readGoldJson, readGoldRun } from "./gold-run.ts";
import { productBindings } from "./references.ts";
import { reviewGold } from "./review-gold.ts";
import { SpendLimitError } from "./spend.ts";
import { validateDraft } from "./validate.ts";

/** Use a separate temporary directory, a synthetic recipe and scripted completions even if a key is present. */
async function demo(path: string) {
  const dir = mkdtempSync(join(privateDirectory(path), "synthetic-"));
  const source = EXAMPLE_SOURCE;
  const draft = JSON.stringify(EXAMPLE_BUNDLE);
  const reference = validateDraft(draft, source);
  if (!reference.ok) throw new Error("Invalid example.");
  const plan = planExperiment(dir, [source], ["demo/one", "demo/two"], productBindings([]));
  const fresh = await execute(plan, (model) => {
    let stage = 0;
    let hinted = false;
    return Promise.resolve((messages) => {
      stage++;
      if (stage === 1) hinted = messages.some((m) => m.content.includes("Optional parser suggestions"));
      const change = model === "demo/one" && !hinted && stage === 2;
      return Promise.resolve({
        text: stage === 1 ? "{}" : change ? draft.replace("1 {clove}", "2 {clove}") : draft,
        costUsd: 0,
      });
    });
  });
  const review = writeReview(plan, new Map([[source.id, reference.bundle]]), fresh);
  return join(basename(dir), "experiments", "v1", basename(review.directory));
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      demo: { type: "string" },
      "gold-run": { type: "string" },
      model: { type: "string", multiple: true },
      execute: { type: "string" },
    },
  });
  const path = values["gold-run"];
  if (values.demo !== undefined) {
    if (path !== undefined || values.model || values.execute !== undefined) throw new Error();
    return demo(values.demo);
  }
  if (!path || !values.model?.length) throw new Error();
  const { root, entries } = readGoldRun(path);
  const gold = new Map<string, Bundle>();
  for (const { source } of entries) {
    const raw = readGoldJson(root, source.id + ".json");
    if (reviewGold(source.id, source, raw).status === "invalid") throw new Error();
    gold.set(source.id, Bundle.parse(raw));
  }
  const plan = planExperiment(
    root,
    entries.map((e) => e.source),
    values.model,
    productBindings(await fixtureProducts()),
  );
  let fresh: Set<string> | undefined;
  if (values.execute !== undefined) {
    // Refuse accidental changes between offline planning and the authorized operator run.
    if (values.execute !== plan.planId) throw new Error();
    const apiKey = process.env["OPENROUTER_API_KEY"];
    if (!apiKey) throw new Error();
    mkdirSync(DATA, { recursive: true });
    fresh = await execute(plan, (model) => researchModel({ apiKey, model, fetch }));
  }
  const review = writeReview(plan, gold, fresh);
  return join("experiments", "v1", basename(review.directory));
}

if (import.meta.main) {
  try {
    const directory = await main();
    process.stdout.write(`Review ${directory} under the supplied directory. Only summary.md is shareable.\n`);
  } catch (error) {
    process.stderr.write(
      error instanceof SpendLimitError
        ? "Research spending limit reached.\n"
        : "Experiment stopped. Check the prepared run, references, distinct models and private cache before resuming.\n",
    );
    process.exitCode = 1;
  }
}
