import { schema, withNamespace } from "@honestonions/db";
import { Ref, Version } from "@honestonions/recipe-schema";
import { and, eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { dependenciesOf } from "./commit.ts";
import { type MirrorPreview, type MirrorSnapshot, previewMirrorExport } from "./mirror-preview.ts";
import { exportMirror, type MirrorFile } from "./mirror.ts";
import { listRefs } from "./objects.ts";

/** Read the selected refs together, then follow only immutable local parents and Locks. */
async function readSnapshot(
  db: NodePgDatabase,
  householdId: string,
  selection: readonly Ref[],
): Promise<MirrorSnapshot> {
  return withNamespace(db, householdId, async (tx) => {
    const names = selection.map(({ name }) => name);
    const heads = await tx
      .select({ name: schema.refs.name, target: schema.refs.target, seq: schema.refs.seq })
      .from(schema.refs)
      .where(and(eq(schema.refs.namespaceId, householdId), inArray(schema.refs.name, names)));
    const byName = new Map(heads.map((head) => [head.name, head]));
    const refs = selection.map((exported) => {
      const current = byName.get(exported.name);
      if (!current) throw new Error("Missing mirror selection");
      return { exported, current };
    });

    // Neither a file path nor an incoming Lock can enlarge the read set.
    const seen = new Set(refs.flatMap(({ exported, current }) => [exported.target, current.target]));
    let pending = [...seen];
    const objects: { id: string; version: Version }[] = [];
    while (pending.length) {
      const rows = await tx
        .select({ id: schema.objects.id, body: schema.objects.body })
        .from(schema.objects)
        .where(and(eq(schema.objects.namespaceId, householdId), inArray(schema.objects.id, pending)));
      if (rows.length !== pending.length) throw new Error("Incomplete mirror history");
      pending = [];
      for (const { id, body } of rows) {
        const version = Version.parse(body);
        objects.push({ id, version });
        for (const dependency of dependenciesOf(version)) {
          if (seen.has(dependency)) continue;
          seen.add(dependency);
          pending.push(dependency);
        }
      }
    }
    return { refs, objects };
  });
}

/** Local selection metadata. The files are editable, the exported heads and counters are fixed. */
class HouseholdMirror {
  readonly #householdId: string;
  readonly refs: readonly Readonly<Ref>[];
  readonly files: MirrorFile[];

  constructor(householdId: string, refs: Ref[], files: MirrorFile[]) {
    this.#householdId = householdId;
    this.refs = Object.freeze(refs.map((ref) => Object.freeze(ref)));
    this.files = files;
    Object.freeze(this);
  }

  /** Review a subset in the currently authorized household. Never write a Version or move a ref. */
  async preview(db: NodePgDatabase, householdId: string, files: readonly MirrorFile[]): Promise<MirrorPreview[]> {
    if (householdId !== this.#householdId) throw new Error("Mirror belongs to another household");
    const incoming = files.map(({ path, contents }) => ({ path, contents }));
    const snapshot = await readSnapshot(db, householdId, this.refs);
    return previewMirrorExport(incoming, snapshot);
  }
}

/**
 * Snapshot explicitly selected library heads in an already authorized household.
 * Keep the result locally for preview. Only its files are mirror documents.
 * Parents remain hashes and every locked Version must itself be selected.
 */
export async function exportHouseholdMirror(
  db: NodePgDatabase,
  householdId: string,
  selection: readonly Ref[],
): Promise<HouseholdMirror> {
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
  return new HouseholdMirror(
    householdId,
    heads.map(({ ref }) => ref),
    exportMirror(selected, objects),
  );
}
