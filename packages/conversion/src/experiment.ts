import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdtempSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import { compareCodeUnits } from "@honestonions/engines/core";
import { checkGoldFile, goldCacheDirectory, GoldInputError, privateDirectory } from "./gold-run.ts";
import { parser, suggestions, hintPrompt } from "./ingredient-hints.ts";
import { routerSettings } from "./openrouter.ts";
import { DEFAULT_REPAIRS, type Complete } from "./pipeline.ts";
import { PROMPT_VERSION } from "./prompts.ts";
import type { productBindings } from "./references.ts";
import { slug, type ConversionSource } from "./source.ts";
import { checkedEvidence, observe, type Evidence } from "./stage-evidence.ts";

// The runner constructs these objects in fixed field order. This includes floating point provider settings.
// This fingerprint is for local experiment data, independent of recipe Version identity.
export function revision(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

type Bindings = ReturnType<typeof productBindings>;

export function planExperiment(
  root: string,
  sources: readonly ConversionSource[],
  models: readonly string[],
  bindings: Bindings,
  policy = { infer: true, maxRepairs: DEFAULT_REPAIRS },
) {
  if (
    !models.length ||
    models.some((model) => !model.trim() || model.trim() !== model) ||
    new Set(models.map(slug)).size !== models.length
  )
    throw new GoldInputError("Use distinct, unambiguous model IDs.");
  if (!sources.length || new Set(sources.map((s) => s.id)).size !== sources.length)
    throw new GoldInputError("Expected distinct recipe IDs.");
  const directory = goldCacheDirectory(privateDirectory(root), "experiments", "v1");
  const common = {
    provider: "openrouter",
    settings: routerSettings,
    prompt: PROMPT_VERSION,
    ...policy,
    products: revision([
      bindings.knownProducts,
      [...bindings.knownProductIds].sort(([a], [b]) => compareCodeUnits(a, b)),
    ]),
  };
  const inputs = sources.map((source) => {
    const lines = suggestions(source);
    return { source, hash: revision(source), lines, hints: hintPrompt(lines) };
  });
  const variants = models.flatMap((model, i) =>
    [false, true].map((assisted) => {
      const config = { ...common, model, parser: assisted ? parser : null };
      const name = `Model ${i + 1} ${assisted ? "with hints" : "baseline"}`;
      const cells = inputs.map(({ source, hash, lines, hints }) => {
        const prompt = assisted ? hints : "";
        const key = revision({ config, hash, prompt });
        return { source, hash, key, lines: assisted ? lines : [], prompt, noHints: assisted && !prompt };
      });
      return { config, name, assisted, cells };
    }),
  );
  const manifest = variants.map(({ config, name, cells }) => ({
    name,
    config,
    recipes: cells.map(({ source, hash, key, lines, noHints }) => ({
      id: source.id,
      source: hash,
      key,
      lines,
      noHints,
    })),
  }));
  const planId = revision(manifest);
  const path = join(directory, `plan-${planId}.json`);
  const text = JSON.stringify(manifest, null, 2) + "\n";
  if (!checkGoldFile(path)) writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  else if (readFileSync(path, "utf8") !== text) throw new GoldInputError("Experiment plan changed.");
  return { directory, variants, bindings, planId };
}
export type Plan = ReturnType<typeof planExperiment>;
export type Variant = Plan["variants"][number];
type Cell = Variant["cells"][number];
export type Saved = { state: "missing" } | { state: "unreadable" } | { state: "ok"; data: Evidence };

function recordPath(plan: Plan, cell: Cell) {
  return join(plan.directory, cell.key + ".json");
}

export function readResult(plan: Plan, variant: Variant, cell: Cell): Saved {
  try {
    const path = recordPath(plan, cell);
    if (!checkGoldFile(path)) return { state: "missing" };
    const record = z
      .strictObject({ key: z.literal(cell.key), data: z.unknown(), digest: z.string() })
      .parse(JSON.parse(readFileSync(path, "utf8")));
    if (record.digest !== revision([cell.key, record.data])) return { state: "unreadable" };
    return { state: "ok", data: checkedEvidence(record.data, cell.source, variant.config) };
  } catch {
    return { state: "unreadable" };
  }
}

/** Publish only complete, validated records. No partial JSON survives at a resumable cache path. */
function save(plan: Plan, cell: Cell, data: Evidence) {
  const tmp = mkdtempSync(join(plan.directory, "pending-"));
  const file = join(tmp, "record.json");
  const record = { key: cell.key, data, digest: revision([cell.key, data]) };
  writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600 });
  const target = recordPath(plan, cell);
  if (checkGoldFile(target)) throw new GoldInputError("Unexpected concurrent result.");
  renameSync(file, target);
  rmdirSync(tmp);
}

/** Sequential execution. Open each metered model only after the previous model's charges reached the ledger. */
export async function execute(plan: Plan, connect: (model: string) => Complete | Promise<Complete>, limit = Infinity) {
  const fresh = new Set<string>();
  for (const variant of plan.variants) {
    let complete: Complete | undefined;
    for (const cell of variant.cells) {
      if (fresh.size >= limit) return fresh;
      if (cell.noHints) continue;
      const saved = readResult(plan, variant, cell);
      if (saved.state === "ok") continue;
      if (saved.state === "unreadable") throw new GoldInputError("Inspect the unreadable result before resuming.");
      complete ??= await connect(variant.config.model);
      const { maxRepairs, infer } = variant.config;
      const evidence = await observe(cell.source, { complete, maxRepairs, ...plan.bindings }, cell.prompt, infer);
      save(plan, cell, checkedEvidence(evidence, cell.source, variant.config));
      fresh.add(cell.key);
    }
  }
  return fresh;
}
