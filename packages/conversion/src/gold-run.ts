import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { Implementation, parseStrictJson } from "@honestonions/recipe-schema";
import manifest from "../gold-manifest.json" with { type: "json" };
import { sourceEntry } from "./cache.ts";
import { sourceSchema } from "./source.ts";

/** Diagnostics with only fixed text and public manifest ids are safe for the terminal. */
export class GoldInputError extends Error {}

export function privateDirectory(path: string): string {
  if (isAbsolute(path)) {
    const root = realpathSync(path);
    const rel = relative(join(import.meta.dirname, "../../.."), root);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return root;
  }
  throw new GoldInputError("Use an absolute directory outside the checkout.");
}

/** Reject links in the private tree, including dangling symlinks and hard-linked cache files. */
export function checkGoldFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) throw new GoldInputError("Expected a regular file without links.");
  return true;
}

export function readGoldJson(root: string, file: string): unknown {
  const path = join(root, file);
  if (!lstatSync(dirname(path)).isDirectory() || !checkGoldFile(path)) throw new GoldInputError("Missing gold file.");
  return parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
}

function sources(root: string) {
  const ids = manifest.recipes.map(({ id }) => Implementation.shape.id.parse(id));
  if (new Set(ids).size !== ids.length) throw new GoldInputError("Duplicate id in gold-manifest.json.");
  return ids.map((id) => {
    try {
      // The saved arrays already contain textPieces output. Splitting or decoding a second time can
      // change literal markup, move the cited lines and change the hash used by start and eval.
      const source = sourceSchema.parse(readGoldJson(root, `sources/${id}.json`));
      if (
        source.id === id &&
        source.title.trim() &&
        source.steps.length > 0 &&
        [...source.ingredients, ...source.steps].every((line) => line.trim() && !/[\r\n]/.test(line))
      )
        return sourceEntry("gold", id, source);
    } catch {
      // Never print parser diagnostics, which can include private text.
    }
    throw new GoldInputError(
      `Check sources/${id}.json for a matching id, title and nonblank ingredient and step lines.`,
    );
  });
}

/** Bind subsequent commands to the exact manifest and source revision prepared together. */
function inputs(entries: ReturnType<typeof sources>) {
  return entries.map(({ file }) => file).join("\n") + "\n";
}

export function prepareGold(path: string) {
  const root = privateDirectory(path);
  const entries = sources(root);
  const directory = mkdtempSync(join(dirname(root), "gold-run-"));
  mkdirSync(join(directory, "sources"), { mode: 0o700 });
  mkdirSync(join(directory, "conversions"), { mode: 0o700 });
  for (const { source } of entries) {
    writeFileSync(join(directory, "sources", source.id + ".json"), JSON.stringify(source, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  }
  writeFileSync(join(directory, "conversions", ".inputs"), inputs(entries), { flag: "wx", mode: 0o600 });
  return { directory, count: entries.length };
}

export function readGoldRun(path: string) {
  const root = privateDirectory(path);
  const entries = sources(root);
  const cache = join(root, "conversions");
  const index = join(cache, ".inputs");
  if (
    !lstatSync(cache, { throwIfNoEntry: false })?.isDirectory() ||
    !checkGoldFile(index) ||
    readFileSync(index, "utf8") !== inputs(entries)
  ) {
    throw new GoldInputError("Expected an unchanged source set from prepare-gold.");
  }
  return { root, entries, cache };
}

/** Create one level at a time. A recursive mkdir could follow a link back into the checkout. */
export function goldCacheDirectory(cache: string, model: string, prompt: string) {
  let path = cache;
  for (const part of [model, prompt]) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) mkdirSync(path, { mode: 0o700 });
    else if (!stat.isDirectory()) throw new GoldInputError("Expected a private cache directory without links.");
  }
  return path;
}
