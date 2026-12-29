import type { Ref } from "@honestonions/recipe-schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { exportHouseholdMirror } from "./mirror-selection.ts";
import type { MirrorFile } from "./mirror.ts";

async function privateDirectory(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || (info.mode & 0o077n) !== 0n) throw new Error("Expected a private mirror directory");
  return { path, dev: info.dev, ino: info.ino };
}

async function entries(directory: Awaited<ReturnType<typeof privateDirectory>>) {
  const { dev, ino } = await privateDirectory(directory.path);
  if (dev !== directory.dev || ino !== directory.ino) throw new Error("Mirror directory was replaced");
  return readdir(directory.path, { withFileTypes: true });
}

async function readRecipe(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular mirror file without links");
    // Reject malformed UTF-8 and retain any BOM so it can't pass a byte-for-byte check.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await handle.readFile());
  } finally {
    await handle.close();
  }
}

/**
 * Write an authorized household's selected heads to a fresh private temporary directory outside the checkout.
 * Only exportHouseholdMirror supplies paths. The returned handle keeps the original refs in this process.
 *
 * - Call handle.verify(householdId) to repeat the initial check of every path and byte.
 * - Edit only the Implementation or Lock in handle.directory/recipes/recipe-<id>.json.
 *   Keep versionId and parents. Call handle.preview(db, householdId) with the currently authorized household.
 *   This reports changes and conflicts without saving Versions, moving refs or rewriting files.
 *
 * Both checks require the complete tree with no extra entries or links. Use a trusted local filesystem
 * and finish editing before each check. Remove the directory when finished. There is no reopen or remote sync.
 */
export async function exportLocalMirror(db: NodePgDatabase, householdId: string, selection: readonly Ref[]) {
  const mirror = await exportHouseholdMirror(db, householdId, selection);
  const parent = await realpath(tmpdir());
  const rel = relative(join(import.meta.dirname, "../../.."), parent);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) {
    throw new Error("Choose a temporary directory outside the checkout");
  }

  const directory = await mkdtemp(join(parent, "hon-mirror-"));
  try {
    const root = await privateDirectory(directory);
    const folder = join(directory, "recipes");
    await mkdir(folder, { mode: 0o700 });
    const recipes = await privateDirectory(folder);
    const paths = new Set(mirror.files.map(({ path }) => path));
    for (const { path, contents } of mirror.files) {
      await writeFile(join(directory, path), contents, { flag: "wx", mode: 0o600 });
    }

    async function read(authorizedHouseholdId: string): Promise<MirrorFile[]> {
      if (authorizedHouseholdId !== householdId) throw new Error("Mirror belongs to another household");
      const top = await entries(root);
      if (top.length !== 1 || top[0]?.name !== "recipes" || !top[0].isDirectory()) {
        throw new Error("Unexpected mirror directory contents");
      }
      const files = await entries(recipes);
      if (files.length !== paths.size || files.some((file) => !file.isFile() || !paths.has("recipes/" + file.name))) {
        throw new Error("Missing or unexpected mirror file");
      }

      const incoming: MirrorFile[] = [];
      for (const { path } of mirror.files) incoming.push({ path, contents: await readRecipe(join(directory, path)) });
      return incoming;
    }

    async function verify(authorizedHouseholdId: string) {
      const files = await read(authorizedHouseholdId);
      if (files.some(({ contents }, index) => contents !== mirror.files[index]?.contents)) {
        throw new Error("Mirror files differ from the export");
      }
    }

    await verify(householdId);
    return Object.freeze({
      directory,
      verify,
      async preview(db: NodePgDatabase, authorizedHouseholdId: string) {
        return mirror.preview(db, authorizedHouseholdId, await read(authorizedHouseholdId));
      },
    });
  } catch (error) {
    // The directory has not yet been handed to the editor.
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
