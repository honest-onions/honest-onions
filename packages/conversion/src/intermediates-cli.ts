// `pnpm --filter @honestonions/conversion intermediates --model <id> --conversions <model-slug> [--prompt 1] [--concurrency n] [--limit n]`:
// names the intermediates of the cached conversions (research/data/, one reply per recipe, so a run resumes),
// then writes research/products/candidates.csv and coverage.svg and prints the numbers. Only Product names
// and counts leave research/data/ (ADR-016). Needs OPENROUTER_API_KEY.
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Bundle } from "@honestonions/recipe-schema";
import * as z from "zod";
import { DATA, fixtureProducts, PRODUCTS, researchModel } from "./cli-data.ts";
import {
  baseOf,
  candidates,
  conversionsDirectory,
  coverageSvg,
  fitZipf,
  heldOutShare,
  namePrompt,
  namesToCover,
  parseNames,
  rank,
  rankedCsv,
  singletonShare,
} from "./intermediates.ts";
import { SpendLimitError } from "./spend.ts";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    model: { type: "string" },
    conversions: { type: "string" },
    // A prompt version whose cache to name, when not the current one.
    prompt: { type: "string" },
    concurrency: { type: "string", default: "1" },
    limit: { type: "string" },
  },
});
const apiKey = process.env["OPENROUTER_API_KEY"];
if (values.model === undefined || values.conversions === undefined || apiKey === undefined) {
  throw new Error("need --model, --conversions, and OPENROUTER_API_KEY");
}

const complete = await researchModel({ apiKey, model: values.model, fetch });

const bases = [...new Set((await fixtureProducts()).map((product) => product.slug))].sort();

const source = conversionsDirectory(DATA, values.conversions, values.prompt);
const out = `${DATA}intermediates/${values.conversions}`;
await mkdir(out, { recursive: true });

const named = new Map<string, string[]>();
let skipped = 0;
let uses = 0;
// --limit is a smoke test: it names the first n conversions and writes no results.
const queue = readdirSync(source)
  .sort()
  .slice(0, values.limit === undefined ? undefined : Number(values.limit));

async function nameNext(): Promise<void> {
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    const cached = z
      .object({ bundle: Bundle.optional() })
      .parse(JSON.parse(await readFile(`${source}/${file}`, "utf8")));
    const impl = cached.bundle?.implementations[0];
    if (impl === undefined || candidates(impl).length === 0) {
      skipped += 1;
      continue;
    }
    const prompt = namePrompt(impl.name ?? impl.id, impl, bases, cached.bundle?.products);
    const hash = createHash("sha256").update(JSON.stringify(prompt)).digest("hex").slice(0, 12);
    const path = `${out}/${file.replace(/\.json$/, "")}-${hash}.txt`;
    try {
      const text = existsSync(path) ? await readFile(path, "utf8") : (await complete(prompt)).text;
      const names = parseNames(text, impl);
      await writeFile(path, text);
      named.set(file, [...names.values()]);
      uses += names.size;
    } catch (error) {
      if (error instanceof SpendLimitError) throw error;
      skipped += 1;
      process.stderr.write(`ERROR ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}

await Promise.all(Array.from({ length: Math.max(1, Number(values.concurrency)) }, nameNext));

// In file order, not the order the replies came back, so the split below is the same on every run.
const recipes = [...named].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, names]) => names);
const ranked = rank(recipes);
await mkdir(PRODUCTS, { recursive: true });
if (values.limit === undefined) {
  await writeFile(`${PRODUCTS}candidates.csv`, rankedCsv(ranked));
  await writeFile(`${PRODUCTS}coverage.svg`, coverageSvg(ranked));
}

const fit = fitZipf(ranked);
const covering = (list: typeof ranked): string =>
  [0.5, 0.8, 0.95].map((share) => `${String(share * 100)}%: ${String(namesToCover(list, share))}`).join(", ");
const bareRecipes = recipes.map((names) => names.map(baseOf));
const bare = rank(bareRecipes);
const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;
// How the distinct names grow with the corpus: a registry that saturates stops growing.
const growth = [4, 2, 1].map((part) => {
  const first = recipes.slice(0, Math.floor(recipes.length / part));
  return `${String(first.length)}: ${String(rank(first).length)}`;
});
process.stdout.write(
  [
    `recipes ${String(recipes.length)}, skipped ${String(skipped)}`,
    `named nodes ${String(uses)}, uses (once per recipe) ${String(ranked.reduce((sum, r) => sum + r.uses, 0))}`,
    `distinct names ${String(ranked.length)}, used once ${(singletonShare(ranked) * 100).toFixed(1)}%`,
    `names covering ${covering(ranked)}`,
    `bases without state: ${String(bare.length)}, covering ${covering(bare)}`,
    `held-out uses already named: names ${percent(heldOutShare(recipes))}, bases ${percent(heldOutShare(bareRecipes))}`,
    `distinct names by recipes read, ${growth.join(", ")}`,
    `Zipf fit (names used twice or more): s ${fit.s.toFixed(2)}, c ${fit.c.toFixed(1)}, r2 ${fit.r2.toFixed(3)}`,
    "",
  ].join("\n"),
);
