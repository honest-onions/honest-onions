import { schema, withNamespace } from "@honestonions/db";
import { compareCodeUnits, diff, interfaceDiff, lockedParentUses } from "@honestonions/engines/core";
import { Version } from "@honestonions/recipe-schema";
import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { ForkLineage } from "./forks.ts";
import { getVersion, listRefs } from "./objects.ts";
import { loadRecipe } from "./recipes.ts";
import { closureOf } from "./sync.ts";

/** History edges are parents only. A locked child is never a merge base. */
async function historyOf(db: NodePgDatabase, namespaceId: string) {
  const rows = await withNamespace(db, namespaceId, (tx) =>
    tx
      .select({
        id: schema.objects.id,
        parents: sql<unknown>`${schema.objects.body} -> 'parents'`,
        lineage: sql<unknown>`${schema.objects.body} -> 'lineage'`,
      })
      .from(schema.objects)
      .where(eq(schema.objects.namespaceId, namespaceId)),
  );
  const parents = new Map(rows.map((row) => [row.id, Version.shape.parents.parse(row.parents)]));
  const records = new Map(rows.map((row) => [row.id, row.lineage]));
  const ancestors = (id: string) => new Set(closureOf(parents, [id]));
  return { parents, records, ancestors };
}

/**
 * Read the two heads with their own Locks. Undefined means the fork no longer supports
 * this comparison. Null means its history already contains this upstream Version.
 */
export async function previewFork(db: NodePgDatabase, namespaceId: string, origin: ForkLineage) {
  const { fork, upstream } = origin;
  const { parents, records, ancestors } = await historyOf(db, namespaceId);
  const ours = ancestors(fork.target);
  const theirs = ancestors(upstream.target);
  if (!ours.has(origin.base) || !theirs.has(origin.base)) return undefined;
  if (ours.has(upstream.target)) return null;

  // A common ancestor is nearest if it is not the parent of another common ancestor.
  const common = [...ours].filter((id) => theirs.has(id));
  const nearest = new Set(common);
  for (const id of common) for (const parent of parents.get(id) ?? []) nearest.delete(parent);
  const [baseId] = [...nearest].sort(compareCodeUnits);
  if (!baseId) return undefined;
  const [base, local, incoming] = await Promise.all([
    getVersion(db, namespaceId, baseId),
    loadRecipe(db, namespaceId, fork.target),
    loadRecipe(db, namespaceId, upstream.target),
  ]);
  if (!base || !local || !incoming || local.issues.length || incoming.issues.length) return undefined;

  const compatibility = interfaceDiff(
    { lib: local.library, id: local.root },
    { lib: incoming.library, id: incoming.root },
    { requireResolved: true },
  );
  if (!compatibility) return undefined;

  // Each Version records changes from its first parent only. A merge can discard
  // its second parent's refactors, and a later edit can undo a first-parent split.
  const before = ancestors(baseId);
  const lineage = (head: string, version: Version) => {
    const path: string[] = [];
    for (let id: string | undefined = head; id !== undefined && !before.has(id); id = parents.get(id)?.[0])
      path.push(id);
    const changes = path.reverse().flatMap((id) => Version.shape.lineage.parse(records.get(id) ?? undefined) ?? []);
    return diff(base, version, changes).lineage;
  };
  const descendants: { newer: string; older: string }[] = [];
  for (const [at, left] of Object.entries(local.version.lock)) {
    const right = incoming.version.lock[at];
    if (!right || left === right) continue;
    if (ancestors(left).has(right)) descendants.push({ newer: left, older: right });
    else if (ancestors(right).has(left)) descendants.push({ newer: right, older: left });
  }
  const visible = new Map<string, Version>();
  if (compatibility.compatibility === "breaking") {
    for (const { ref, version } of await listRefs(db, namespaceId)) {
      if (!ref.name.startsWith("draft/")) visible.set(ref.target, version);
    }
  }
  const uses = lockedParentUses(
    [...visible.values()],
    { version: local.version, lib: local.library },
    { version: incoming.version, lib: incoming.library },
  );
  return {
    base,
    local: local.version,
    upstream: incoming.version,
    lineage: { ours: lineage(fork.target, local.version), theirs: lineage(upstream.target, incoming.version) },
    descendants,
    compatibility,
    uses,
  };
}
