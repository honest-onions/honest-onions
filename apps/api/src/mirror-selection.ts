import { Ref, type Version } from "@honestonions/recipe-schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { exportMirror, type MirrorFile } from "./mirror.ts";
import { listRefs } from "./objects.ts";

/**
 * Snapshot explicitly selected library heads in an already authorized household.
 * Keep the returned refs locally for preview. Only the files are mirror documents.
 * Parents remain hashes and every locked Version must itself be selected.
 */
export async function exportHouseholdMirror(
  db: NodePgDatabase,
  householdId: string,
  selection: readonly Ref[],
): Promise<{ files: MirrorFile[]; refs: Ref[] }> {
  const expected = Ref.array().min(1).parse(selection);
  const names = new Set<string>();
  for (const { name } of expected) {
    if (name.startsWith("draft/")) throw new Error("Cannot mirror a draft ref");
    if (names.has(name)) throw new Error("Duplicate mirror ref");
    names.add(name);
  }

  const heads = await listRefs(db, householdId, expected);
  if (heads.length !== expected.length) throw new Error("Missing or stale mirror selection");

  const selected = new Map<string, string>();
  const objects = new Map<string, Version>();
  for (const { ref, version } of heads) {
    const implementation = version.implementation.id;
    if (selected.has(implementation)) throw new Error("Duplicate mirror Implementation");
    selected.set(implementation, ref.target);
    objects.set(ref.target, version);
  }
  return { files: exportMirror(selected, objects), refs: heads.map(({ ref }) => ref) };
}
