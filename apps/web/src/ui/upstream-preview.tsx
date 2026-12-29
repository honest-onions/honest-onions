import { useEffect, useRef, useState } from "react";
import { actionOf } from "./draft.ts";
import { productName, compareCodeUnits, diff, interfaceDiff, merge, portFor, usesIn } from "@honestonions/engines/core";
import { canonicalJson, versionId, type Version } from "@honestonions/recipe-schema";

type Diff = ReturnType<typeof diff>;
type Entity = Diff["changes"][number]["entity"];
type Conflict = ReturnType<typeof merge>["conflicts"][number];
type MergeOptions = NonNullable<Parameters<typeof merge>[3]>;

/** The library must resolve this Version's exact Lock. */
export interface ResolvedVersion {
  readonly version: Version;
  readonly lib: Parameters<typeof interfaceDiff>[0]["lib"];
}

/** One followed source, supplied in the dependency author's preference order. */
export interface FollowedUpstream {
  readonly name: string;
  readonly review?: {
    readonly base: Version;
    readonly upstream: ResolvedVersion;
    readonly options?: MergeOptions;
  };
}

interface UpstreamPreviewProps {
  readonly local: ResolvedVersion;
  readonly upstreams: readonly FollowedUpstream[];
  readonly parents: readonly Version[];
  readonly onDismiss?: () => void;
}

interface FieldRow {
  readonly label: string;
  local?: string;
  upstream?: string;
}

interface StepGroup {
  readonly fields: Map<string, FieldRow>;
  readonly conflicts: Conflict[];
}

function value(v: unknown): string {
  return v === undefined ? "(absent)" : canonicalJson(v);
}

function entityLabel(entity: Entity): string {
  const parts = [
    entity.type,
    entity.kind,
    entity.port,
    entity.edge,
    entity.key,
    entity.index === undefined ? undefined : `#${entity.index + 1}`,
  ];
  return parts.filter((part) => part !== undefined).join(" ");
}

function stepLabel(id: string | undefined, versions: readonly Version[]): string {
  if (id === undefined) return "Recipe and outputs";

  for (const version of versions) {
    const node = version.implementation.nodes.find((n) => n.id === id);
    if (node?.kind === "op") {
      if ("text" in node && typeof node.text === "string" && node.text.length > 0) {
        return `Step ${id} — ${node.text}`;
      }
      return `Step ${id} — ${actionOf(node) || id}`;
    }
  }
  return `Step ${id}`;
}

function groupChanges(local: Diff, upstream: Diff, conflicts: readonly Conflict[]) {
  const groups = new Map<string | undefined, StepGroup>();

  function group(id: string | undefined): StepGroup {
    const existing = groups.get(id);
    if (existing) return existing;

    const created: StepGroup = { fields: new Map(), conflicts: [] };
    groups.set(id, created);
    return created;
  }

  function collect(side: "local" | "upstream", result: Diff) {
    function put(id: string | undefined, key: string, label: string, description: string) {
      const fields = group(id).fields;
      const row: FieldRow = fields.get(key) ?? { label };
      row[side] = description;
      fields.set(key, row);
    }

    for (const change of result.changes) {
      const entity = change.entity;
      const label = entityLabel(entity);

      if (change.change === "changed") {
        for (const [name, field] of Object.entries(change.fields)) {
          put(
            entity.node,
            canonicalJson([entity, name]),
            `${label} · ${name}`,
            `${value(field.from)} → ${value(field.to)}`,
          );
        }
        continue;
      }

      const action = change.change === "added" ? "Added" : "Removed";
      put(entity.node, canonicalJson([entity]), label, action);

      for (const [name, field] of Object.entries(change.fields)) {
        put(entity.node, canonicalJson([entity, name]), `${label} · ${name}`, `${action} ${value(field)}`);
      }
    }

    for (const order of result.order) {
      if (!order.reordered) continue;
      const sequence = (entities: readonly Entity[]) =>
        entities.map((entity) => entity.node ?? entity.port ?? entityLabel(entity)).join(", ");

      put(
        order.list.node,
        canonicalJson(["order", order.list]),
        `Order of ${order.list.list}`,
        `${sequence(order.from)} → ${sequence(order.to)}`,
      );
    }

    for (const record of result.lineage) {
      put(
        undefined,
        canonicalJson(["lineage", record]),
        `Lineage · ${record.kind}`,
        `${record.from.join(", ")} → ${record.to.join(", ")}`,
      );
    }
  }

  collect("local", local);
  collect("upstream", upstream);

  for (const conflict of conflicts) {
    group(conflict.entity?.node).conflicts.push(conflict);
  }

  return [...groups.entries()].sort(([a], [b]) => compareCodeUnits(a ?? "", b ?? ""));
}

function ConflictDetail({ conflict }: { readonly conflict: Conflict }) {
  const subject = [conflict.entity === undefined ? undefined : entityLabel(conflict.entity), conflict.field]
    .filter((part) => part !== undefined)
    .join(" · ");

  return (
    <li>
      <strong>{conflict.class}</strong>
      {subject && ` — ${subject}`}
      {conflict.message && <p>{conflict.message}</p>}
      {("base" in conflict || "ours" in conflict || "theirs" in conflict) && (
        <dl>
          <dt>Base</dt>
          <dd>{value(conflict.base)}</dd>
          <dt>Local</dt>
          <dd>{value(conflict.ours)}</dd>
          <dt>Upstream</dt>
          <dd>{value(conflict.theirs)}</dd>
        </dl>
      )}
    </li>
  );
}

function ParentUses({
  parents,
  local,
  upstream,
}: {
  readonly parents: readonly Version[];
  readonly local: ResolvedVersion;
  readonly upstream: ResolvedVersion;
}) {
  const lockedId = versionId(local.version);
  const before = local.version.implementation;
  const after = upstream.version.implementation;

  const uses = parents.flatMap((parent) =>
    usesIn(parent.implementation).flatMap(({ at, use }) => {
      if (
        !("implementation" in use.select) ||
        use.select.implementation !== before.id ||
        parent.lock[at] !== lockedId
      ) {
        return [];
      }

      const oldPort = portFor(local.lib, before, use.product);
      const newPort = portFor(upstream.lib, after, use.product);

      return [
        {
          path: `${parent.implementation.id}/${at}`,
          parentId: versionId(parent),
          product: productName(local.lib, use.product),
          oldPort: oldPort?.port,
          newPort: newPort?.port,
        },
      ];
    }),
  );

  uses.sort((a, b) => compareCodeUnits(a.path, b.path) || compareCodeUnits(a.parentId, b.parentId));

  return (
    <section aria-label="Parent uses to review">
      <h4>Parent uses to review</h4>
      {uses.length === 0 ? (
        <p>No supplied parent use is locked to this local Version.</p>
      ) : (
        <>
          <p>
            These uses are locked to <code>{lockedId}</code>. Check their requirements against the breaking findings
            above.
          </p>
          <ul>
            {uses.map((use) => (
              <li key={canonicalJson([use.parentId, use.path])}>
                <strong>{use.path}</strong> requests <code>{use.product}</code>.
                <p>
                  Local output {use.oldPort ?? "(unresolved)"} → upstream output {use.newPort ?? "(no matching output)"}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Review({
  local,
  review,
  parents,
}: {
  readonly local: ResolvedVersion;
  readonly review: NonNullable<FollowedUpstream["review"]>;
  readonly parents: readonly Version[];
}) {
  const { base, upstream, options } = review;
  const ours = diff(base, local.version, options?.lineage?.ours);
  const theirs = diff(base, upstream.version, options?.lineage?.theirs);
  const result = merge(base, local.version, upstream.version, options);
  const compatibility = interfaceDiff(
    { lib: local.lib, id: local.version.implementation.id },
    { lib: upstream.lib, id: upstream.version.implementation.id },
  );
  const groups = groupChanges(ours, theirs, result.conflicts);

  return (
    <>
      <p>
        <strong>{result.conflicts.length === 0 ? "Clean merge" : "Merge conflicts"}</strong>
        {result.conflicts.length > 0 && ` (${result.conflicts.length})`}
      </p>

      <section aria-label="Interface compatibility">
        <h4>Interface compatibility</h4>
        {compatibility.compatibility === "compatible" ? (
          <p>Compatible with the locked local Version.</p>
        ) : (
          <>
            <p>
              <strong>Breaking change</strong> — explicit acceptance required.
            </p>
            <ul>
              {compatibility.reasons.map((finding, index) => (
                <li key={canonicalJson([finding, index])}>
                  <strong>{finding.part}</strong> at <code>{finding.at}</code> — {finding.reason}
                </li>
              ))}
            </ul>
            <ParentUses parents={parents} local={local} upstream={upstream} />
          </>
        )}
      </section>

      <h4>Changes from the common base</h4>
      {groups.length === 0 && <p>No recipe or Lock changes.</p>}

      {groups.map(([id, group]) => {
        const label = stepLabel(id, [base, local.version, upstream.version]);

        return (
          <section key={canonicalJson([id ?? ""])} aria-label={label}>
            <h5>{label}</h5>
            {group.fields.size > 0 && (
              <table aria-label={label}>
                <thead>
                  <tr>
                    <th scope="col">Field</th>
                    <th scope="col">Local vs base</th>
                    <th scope="col">Upstream vs base</th>
                  </tr>
                </thead>
                <tbody>
                  {[...group.fields.entries()]
                    .sort(([a], [b]) => compareCodeUnits(a, b))
                    .map(([key, row]) => (
                      <tr key={key}>
                        <th scope="row">{row.label}</th>
                        <td>{row.local ?? "Unchanged"}</td>
                        <td>{row.upstream ?? "Unchanged"}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            )}
            {group.conflicts.length > 0 && (
              <ul aria-label="Unresolved conflicts">
                {group.conflicts.map((conflict, index) => (
                  <ConflictDetail key={canonicalJson([conflict, index])} conflict={conflict} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </>
  );
}

/** Compares supplied Versions without selecting an upstream, saving a merge or changing a ref. */
export function UpstreamPreview({ local, upstreams, parents, onDismiss }: UpstreamPreviewProps) {
  const [dismissed, setDismissed] = useState(false);
  const status = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (dismissed) status.current?.focus();
  }, [dismissed]);

  function dismiss() {
    setDismissed(true);
    onDismiss?.();
  }

  if (dismissed) {
    return (
      <p role="status" tabIndex={-1} ref={status}>
        Preview dismissed. No changes were applied.
      </p>
    );
  }

  return (
    <section
      aria-label="Upstream preview"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      }}
    >
      <h2>Review upstream changes</h2>
      <button type="button" onClick={dismiss}>
        Dismiss preview
      </button>

      <p>Read-only preview. Your current Version and all parent Locks stay unchanged.</p>
      <p>
        Only a compatible update from the preferred upstream within the dependency’s version constraint can advance
        automatically when floating is enabled. Switching forks and accepting merges require an explicit choice.
      </p>

      {upstreams.length === 0 ? (
        <p>No followed upstreams.</p>
      ) : (
        <ol aria-label="Followed upstreams in preference order">
          {upstreams.map(({ name, review }, index) => (
            <li key={canonicalJson([name, index])}>
              <article aria-label={name}>
                <h3>{name}</h3>
                <p>{index === 0 ? "Preferred upstream" : "Suggestion only"}</p>
                {review === undefined ? (
                  <p>Upstream unavailable. The current resolution stays in place.</p>
                ) : (
                  <Review local={local} review={review} parents={parents} />
                )}
              </article>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
