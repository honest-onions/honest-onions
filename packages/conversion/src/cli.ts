// `pnpm --filter @honestonions/conversion start --model <id> [--corpus yamakata-r-100] [--limit n] [--concurrency n]`: converts the
// local corpora (`pnpm --filter @honestonions/corpora start` first) to draft L2 bundles in research/data/, one
// file per (model, prompt version, recipe, source text). --gold-run uses a separate private cache. Needs
// OPENROUTER_API_KEY. Recipe text goes only to the model; nothing here is committed (ADR-016).
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import * as z from "zod";
import { conversionEntry, corpusSource } from "./cache.ts";
import { DATA, fixtureProducts, researchModel } from "./cli-data.ts";
import { checkGoldFile, GoldInputError, goldCacheDirectory, readGoldRun } from "./gold-run.ts";
import { convert, type Complete } from "./pipeline.ts";
import { PROMPT_VERSION } from "./prompts.ts";
import { productBindings } from "./references.ts";
import { slug } from "./source.ts";
import { SpendLimitError } from "./spend.ts";

const corpusSchema = z.array(corpusSource);

function options() {
  const { values } = parseArgs({
    // pnpm passes a literal "--" through.
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      model: { type: "string" },
      corpus: { type: "string" },
      "gold-run": { type: "string" },
      limit: { type: "string", default: "1" },
      "retry-failed": { type: "boolean", default: false },
      concurrency: { type: "string", default: "1" },
    },
  });
  if (values["gold-run"] !== undefined && values.corpus !== undefined) {
    throw new GoldInputError("Use --gold-run on its own without --corpus.");
  }
  return values;
}

async function main() {
  const values = options();
  const { model } = values;
  const apiKey = process.env["OPENROUTER_API_KEY"];
  if (!model || !apiKey) throw new GoldInputError("need --model and OPENROUTER_API_KEY");

  // A private run may have no normalized corpus and thus no ledger directory yet.
  if (values["gold-run"] !== undefined) await mkdir(DATA, { recursive: true });
  const complete = await researchModel({ apiKey, model, fetch });

  await startConversions({ ...values, model }, complete);
}

/** The CLI supplies the metered model. Offline tests supply a local response. */
export async function startConversions(values: ReturnType<typeof options> & { model: string }, complete: Complete) {
  const privateRun = values["gold-run"] === undefined ? undefined : readGoldRun(values["gold-run"]);
  const model = slug(values.model);
  const prompt = `prompt-${PROMPT_VERSION}`;
  const limit = Number(values.limit);
  const queue =
    privateRun?.entries.slice(0, limit) ??
    corpusSchema
      .parse(JSON.parse(await readFile(`${DATA}normalized/${values.corpus ?? "yamakata-r-100"}.json`, "utf8")))
      .slice(0, limit)
      .map(conversionEntry);
  const directory = privateRun
    ? goldCacheDirectory(privateRun.cache, model, prompt)
    : `${DATA}conversions/${model}/${prompt}`;
  if (!privateRun) await mkdir(directory, { recursive: true });

  const { knownProducts, knownProductIds } = productBindings(await fixtureProducts());

  let converted = 0;
  let failed = 0;

  async function convertNext(): Promise<void> {
    for (let recipe = queue.shift(); recipe !== undefined; recipe = queue.shift()) {
      const { source, file } = recipe;
      const path = `${directory}/${file}`;
      const exists = privateRun ? checkGoldFile(path) : existsSync(path);
      if (exists) {
        const cached = z.object({ bundle: z.unknown().optional() }).parse(JSON.parse(await readFile(path, "utf8")));
        if (cached.bundle !== undefined || !values["retry-failed"]) continue;
      }
      try {
        const started = Date.now();
        const result = await convert(source, { complete, knownProducts, knownProductIds });
        const seconds = Math.round((Date.now() - started) / 1000);
        await writeFile(
          path,
          `${JSON.stringify({ ...result, seconds }, null, 2)}\n`,
          privateRun ? { mode: 0o600, flag: exists ? "w" : "wx" } : undefined,
        );
        if (result.bundle === undefined) failed += 1;
        else converted += 1;
        const outcome = result.bundle === undefined ? "FAILED" : "ok";
        process.stdout.write(`${outcome} ${source.id}: ${String(result.calls)} calls, $${result.costUsd.toFixed(4)}\n`);
      } catch (error) {
        if (error instanceof SpendLimitError) throw error;
        // A transport error isn't cached: the next run tries this recipe again.
        failed += 1;
        const reason = privateRun
          ? "private conversion failed"
          : error instanceof Error
            ? error.message
            : String(error);
        process.stderr.write(`ERROR ${source.id}: ${reason}\n`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, Number(values.concurrency)) }, convertNext));
  process.stdout.write(
    `converted ${String(converted)}, failed ${String(failed)}; outputs in ${privateRun ? "--gold-run/conversions" : directory}\n`,
  );
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    if (error instanceof SpendLimitError || error instanceof GoldInputError) process.stderr.write(error.message + "\n");
    else if (process.argv.some((arg) => arg === "--gold-run" || arg.startsWith("--gold-run="))) {
      process.stderr.write("Private conversion failed. Check --gold-run, the cache and the spend ledger.\n");
    } else throw error;
    process.exitCode = 1;
  }
}
