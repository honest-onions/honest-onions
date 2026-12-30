import { compareCodeUnits, lockIssues } from "@honestonions/engines/core";
import {
  canonicalJson,
  canonicalVersion,
  Implementation,
  parseStrictJson,
  Version,
  versionId,
} from "@honestonions/recipe-schema";

/** A requested set of refs cannot form a closed mirror export. */
export class InvalidMirrorSelection extends Error {}

/** The household history no longer matches the required heads or ancestry. */
export class MirrorConflict extends Error {}

export interface MirrorFile {
  path: string;
  contents: string;
}

// A single ASCII component per recipe. The prefix also keeps device names like "con" safe on Windows.
export function mirrorPath(implementation: string): string {
  const filename = `recipe-${implementation}.json`;
  if (!Implementation.shape.id.safeParse(implementation).success || filename.length > 255) {
    throw new InvalidMirrorSelection("Invalid mirror path for selected Implementation");
  }
  return `recipes/${filename}`;
}

/**
 * Export one snapshot per selected Implementation (id → Version id) from supplied object bodies.
 * Parents stay references. Never follow a Lock outside the selection or rewrite a Version to hide a pin.
 */
export function exportMirror(
  selected: ReadonlyMap<string, string>,
  objects: ReadonlyMap<string, unknown>,
): MirrorFile[] {
  const versions = new Map<string, Version>();
  const entries = [...selected].sort(([a], [b]) => compareCodeUnits(a, b));
  const snapshots = entries.map(([implementation, id]) => {
    const path = mirrorPath(implementation);
    const body = objects.get(id);
    if (body === undefined) throw new Error(`Missing selected Version ${id} for ${implementation}`);
    const parsed = Version.safeParse(body);
    if (!parsed.success) throw new Error(`Invalid selected Version for ${implementation}`);
    const version = canonicalVersion(parsed.data);
    if (version.implementation.id !== implementation || versionId(version) !== id) {
      throw new Error(`Selected Version does not match ${implementation} at ${id}`);
    }
    versions.set(id, version);
    return { path, id, version };
  });

  return snapshots.map(({ path, id, version }) => {
    const privateChild = version.lineage?.some((record) => "child" in record && !selected.has(record.child));
    if (privateChild || lockIssues(version, versions).length) {
      throw new InvalidMirrorSelection(`Unselected or invalid dependency in ${path}`);
    }
    // Canonicalize record keys before adding whitespace. Array order, including merge parents, is significant.
    const json = canonicalJson({ versionId: id, ...version });
    return { path, contents: JSON.stringify(parseStrictJson(json), null, 2) + "\n" };
  });
}
