import {
  type Diff,
  type Conflict,
  diff,
  graphIssues,
  lineageBetween,
  lockIssues,
  merge,
} from "@honestonions/engines/core";
import { Ref, Version, canonicalJson, canonicalVersion, parseStrictJson, versionId } from "@honestonions/recipe-schema";
import { lineagePath } from "./lineage-path.ts";
import { type MirrorFile as ExportedMirrorFile, mirrorPath } from "./mirror.ts";

/** Trusted local history and the ref snapshots at export and preview time. */
export interface MirrorSnapshot {
  readonly objects: readonly { readonly id: string; readonly version: Version }[];
  readonly refs: readonly { readonly exported: Ref; readonly current: Ref }[];
}

/**
 * Synthetic mirror envelope. The editable Version retains its exported parents.
 * Only the Implementation and Lock are editable. A proposed hash is optional.
 */
export interface MirrorFile {
  readonly base: Ref;
  readonly version: Version;
  readonly proposedId?: string;
}

/** A preview contains semantic evidence and identities, never a synthetic Version or merge draft. */
export interface MirrorPreview {
  readonly status: "unchanged" | "proposed" | "stale";
  readonly name: string;
  readonly baseId: string;
  readonly currentId: string;
  readonly proposedId: string;
  readonly diff: Diff;
  readonly conflicts: readonly Conflict[];
}

function parseDocument(text: string): object {
  const raw = parseStrictJson(text);
  canonicalJson(raw);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Invalid mirror document");
  return raw;
}

function parseFile(text: string): MirrorFile {
  const raw = parseDocument(text);
  if (
    !("base" in raw) ||
    !("version" in raw) ||
    Object.keys(raw).some((k) => !["base", "version", "proposedId"].includes(k))
  ) {
    throw new Error("Invalid mirror envelope");
  }
  const base = Ref.parse(raw.base);
  const version = canonicalVersion(Version.parse(raw.version));
  if (!("proposedId" in raw)) return { base, version };
  if (typeof raw.proposedId !== "string") throw new Error("Invalid proposed id");
  return { base, version, proposedId: raw.proposedId };
}

function checkRecipe(version: Version, objects: ReadonlyMap<string, Version>): void {
  const issues = [...graphIssues(version.implementation), ...lockIssues(version, objects)];
  if (issues.length) throw new Error(issues.join("\n"));
}

function checkParents(version: Version, objects: ReadonlyMap<string, Version>): void {
  const seen = new Set<string>();
  for (const parent of version.parents) {
    if (seen.has(parent)) throw new Error(`Duplicate parent ${parent}`);
    if (!objects.has(parent)) throw new Error(`Unknown parent ${parent}`);
    seen.add(parent);
  }
}

function indexHistory(snapshot: MirrorSnapshot) {
  const objects = new Map<string, Version>();
  for (const { id, version } of snapshot.objects) {
    if (objects.has(id)) throw new Error(`Duplicate object id ${id}`);
    canonicalJson(version);
    const body = canonicalVersion(Version.parse(version));
    if (versionId(body) !== id) throw new Error(`Object hash mismatch ${id}`);
    objects.set(id, body);
  }
  for (const version of objects.values()) {
    checkParents(version, objects);
    checkRecipe(version, objects);
  }

  function get(id: string): Version {
    const version = objects.get(id);
    if (version === undefined) throw new Error(`Unknown Version ${id}`);
    return version;
  }

  function ancestors(id: string): Set<string> {
    const seen = new Set<string>();
    const pending = [id];
    while (pending.length) {
      const next = pending.pop();
      if (next === undefined || seen.has(next)) continue;
      seen.add(next);
      pending.push(...get(next).parents);
    }
    return seen;
  }

  function descends(newer: string, older: string): boolean {
    return objects.has(newer) && ancestors(newer).has(older);
  }

  const refs = new Map<string, { exported: Ref; current: Ref }>();
  for (const pair of snapshot.refs) {
    const exported = Ref.parse(pair.exported);
    const current = Ref.parse(pair.current);
    if (refs.has(exported.name)) throw new Error(`Duplicate ref ${exported.name}`);
    if (
      exported.name !== current.name ||
      current.seq === undefined ||
      exported.seq === undefined ||
      current.seq < exported.seq ||
      (current.seq === exported.seq && current.target !== exported.target)
    ) {
      throw new Error("Inconsistent local ref snapshots");
    }
    const base = get(exported.target);
    const head = get(current.target);
    if (base.implementation.id !== head.implementation.id) {
      throw new Error("Local ref changed Implementation");
    }
    if (!descends(current.target, exported.target)) {
      throw new Error("Declared base is not an ancestor of the local head");
    }
    refs.set(exported.name, { exported, current });
  }

  return { objects, refs, get, ancestors, descends };
}

/**
 * Validates a batch of raw mirror files against a closed local history snapshot.
 * Invalid claims throw. Stale edits return three-way merge conflicts as data.
 */
export function previewMirror(files: readonly string[], snapshot: MirrorSnapshot): MirrorPreview[] {
  return previewFiles(indexHistory(snapshot), files.map(parseFile));
}

/**
 * Preview files from exportMirror. Keep the original Ref pairs locally, one per selected
 * Implementation. A file's versionId identifies its exported base, even after an edit.
 * A subset of files may be reviewed. Omissions never propose deletions.
 */
export function previewMirrorExport(files: readonly ExportedMirrorFile[], snapshot: MirrorSnapshot): MirrorPreview[] {
  const history = indexHistory(snapshot);
  const byPath = new Map<string, Ref>();
  for (const { exported } of history.refs.values()) {
    const path = mirrorPath(history.get(exported.target).implementation.id);
    if (byPath.has(path)) throw new Error(`Duplicate exported path ${path}`);
    byPath.set(path, exported);
  }

  const edits = files.map(({ path, contents }) => {
    const base = byPath.get(path);
    if (!base) throw new Error("Unknown mirror path");
    const raw = parseDocument(contents);
    if (!("versionId" in raw) || raw.versionId !== base.target) {
      throw new Error("Version id does not match the exported ref");
    }
    const { versionId: _id, ...body } = raw;
    return { base, version: canonicalVersion(Version.parse(body)) };
  });
  return previewFiles(history, edits);
}

function previewFiles(history: ReturnType<typeof indexHistory>, files: readonly MirrorFile[]): MirrorPreview[] {
  const names = new Set<string>();
  const implementations = new Set<string>();

  return files.map<MirrorPreview>((file) => {
    const { name, target, seq } = file.base;
    const pair = history.refs.get(name);
    if (pair === undefined) throw new Error(`Unknown ref ${name}`);
    if (names.has(name)) throw new Error(`Duplicate mirror ref ${name}`);
    names.add(name);

    if (target !== pair.exported.target || seq !== pair.exported.seq) {
      throw new Error("Declared base does not match the exported ref");
    }

    const base = history.get(target);
    const head = history.get(pair.current.target);
    const edited = file.version;
    const implId = edited.implementation.id;
    if (implId !== base.implementation.id) throw new Error("Implementation id mismatch");
    if (implementations.has(implId)) throw new Error(`Duplicate Implementation id ${implId}`);
    implementations.add(implId);

    checkParents(edited, history.objects);
    if (canonicalJson(edited.parents) !== canonicalJson(base.parents)) {
      throw new Error("Exported parent claims changed");
    }

    // Restore editable fields before verifying the rest of the exported Version.
    const original = { ...edited, implementation: base.implementation, lock: base.lock };
    if (edited.format !== base.format || versionId(original) !== target) {
      throw new Error("Exported Version header mismatch");
    }
    checkRecipe(edited, history.objects);

    const changes = diff(base, edited);
    const unchanged = versionId(edited) === target;
    const proposedId = unchanged
      ? target
      : versionId(
          Version.parse({
            format: base.format,
            implementation: edited.implementation,
            lock: edited.lock,
            parents: [target],
          }),
        );

    if (file.proposedId !== undefined && file.proposedId !== proposedId) {
      throw new Error("Proposed hash mismatch");
    }

    const common = { name, baseId: target, currentId: pair.current.target, proposedId, diff: changes };
    if (unchanged) return { ...common, status: "unchanged", conflicts: [] };
    if (pair.current.target === target && pair.current.seq === seq) {
      return { ...common, status: "proposed", conflicts: [] };
    }

    const path = lineagePath(pair.current.target, history.ancestors(target), (id) => history.get(id).parents[0]);
    const ours = lineageBetween(
      base,
      head,
      path.map((id) => {
        const version = history.get(id);
        return { records: version.lineage ?? [], nodes: new Set(version.implementation.nodes.map((node) => node.id)) };
      }),
    );
    const { conflicts } = merge(base, head, edited, {
      descends: history.descends,
      lineage: { ours },
    });
    return { ...common, status: "stale", conflicts };
  });
}
