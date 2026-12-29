import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { Implementation, parseStrictJson, StrictJsonError } from "@honestonions/recipe-schema";
import manifest from "../gold-manifest.json" with { type: "json" };
import { reviewGold, invalid, type GoldReview } from "./review-gold.ts";

const usage =
  "Usage: pnpm --filter @honestonions/conversion review-gold --gold <absolute private directory outside this checkout>";

/** Read just the manifest pair. Keep diagnostics, including any data quoted by the parser, in the private report. */
function readPair(root: string, id: string): GoldReview {
  let file = `${id}.json`;
  try {
    const bundle = parseStrictJson(readFileSync(join(root, file), "utf8"));
    file = `sources/${id}.json`;
    const source = parseStrictJson(readFileSync(join(root, file), "utf8"));
    file = "";
    return reviewGold(id, source, bundle);
  } catch (error) {
    if (error instanceof StrictJsonError) return invalid(`${file}: ${error.message}`);
    if (file) return invalid(`Cannot read ${file}. Check that the file exists and is readable.`);
    return invalid(error instanceof Error ? error.message : "Check the bundle and source JSON.");
  }
}

function main(): number {
  const {
    values: { gold },
  } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: { gold: { type: "string" } },
  });
  if (!gold || !isAbsolute(gold)) throw new Error(usage);
  const root = realpathSync(gold);
  const path = relative(join(import.meta.dirname, "../../.."), root);
  if (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)) throw new Error(usage);

  const directory = mkdtempSync(join(root, "review-"));
  const write = (name: string, content: string) => {
    writeFileSync(join(directory, name), content, { flag: "wx", mode: 0o600 });
  };
  const index = [
    "# Private gold review",
    "",
    "Compare each spot check with its source and timeline before accepting the set.",
    "",
  ];
  let flagged = 0;
  for (const recipe of manifest.recipes) {
    const id = Implementation.shape.id.parse(recipe.id);
    const review = readPair(root, id);
    if (review.status !== "ready for review") flagged++;
    const title = recipe.spot_check ? `${id} (spot check)` : id;
    index.push(`- [${title}](${id}.md) — ${review.status}. ${recipe.why}`);
    write(`${id}.md`, `# ${title}\n\n${review.report}`);
  }
  write("index.md", index.join("\n") + "\n");
  process.stdout.write(
    `${manifest.recipes.length} reports, ${flagged} flagged. Open ${basename(directory)}/index.md under --gold.\n`,
  );
  return flagged ? 1 : 0;
}

try {
  process.exitCode = main();
} catch {
  process.stderr.write(`${usage}\nCheck that the directory exists and is writable.\n`);
  process.exitCode = 1;
}
