import { compareCodeUnits, graphIssues, lockIssues, usesIn } from "@honestonions/engines/core";
import { type MaturityLevel, type Version, versionId } from "@honestonions/recipe-schema";

export interface ContentReview {
  readonly provenance?: "confirmed" | "incomplete";
  readonly prose?: "reviewed-original" | "reviewed-paraphrased" | "verbatim" | "unreviewed";
}

export interface MediaReview {
  readonly rights?: "confirmed" | "missing";
  readonly attribution?: "confirmed" | "missing" | "not-required";
}

/** Household evidence bound to one immutable Version, including its complete media inventory. */
export interface VersionReview {
  readonly version: string;
  /** Covers all Version metadata, including outputs and conversions, which are
     not nodes and inherit the Version review unless explicitly private. */
  readonly content?: ContentReview;
  /** Storage prose is covered by its containing node or the Version review for outputs. */
  readonly nodes?: ReadonlyMap<string, ContentReview>;
  readonly media?: readonly MediaReview[];
}

export interface ReviewSource {
  readonly review: (id: string) => VersionReview | undefined;
  readonly resolve: (
    id: string,
  ) => { readonly visibility: "private" } | { readonly visibility: "shared"; readonly version: Version } | undefined;
}

type Segment = "node" | "option" | "child" | "media" | "conversion" | "output" | "storage" | "enter" | "exit" | number;
type Location = readonly Segment[];

type Reason =
  | "missing-provenance"
  | "unconfirmed-provenance"
  | "private-source"
  | "unreviewed-prose"
  | "verbatim-prose"
  | "unresolved-child"
  | "private-child"
  | "unchecked-lock"
  | "invalid-lock"
  | "invalid-recipe-graph"
  | "unknown-media-inventory"
  | "missing-media-rights"
  | "missing-media-attribution"
  | "review-unavailable"
  | "below-l2"
  | "unclassified-maturity"
  | "maturity-policy-unresolved";

export interface SharingFinding {
  readonly at: Location;
  readonly reason: Reason;
}

/** Compare the declared level alone. Null means the Version is unclassified. */
export interface MaturityComparison {
  readonly at: Location;
  readonly declared: MaturityLevel | null;
  readonly meetsL2: boolean | null;
  readonly meetsL3: boolean | null;
}

export interface SharingPreview {
  readonly withheld: readonly SharingFinding[];
  readonly review: readonly SharingFinding[];
  readonly maturity: readonly MaturityComparison[];
}

type Provenance = Version["implementation"]["provenance"];

/** Reviews a selected Version and its exact locked children without producing publish permission. */
export function sharingPreview(selected: Version, source: ReviewSource): SharingPreview {
  const withheld: SharingFinding[] = [];
  const maturity: MaturityComparison[] = [];
  // Bound repeated paths through a shared recipe DAG. An incomplete preview
  // withholds the whole selection instead of implying the rest was reviewed.
  let remaining = 1000;
  const exhausted = new Error("review limit");
  const review: SharingFinding[] = [{ at: [], reason: "maturity-policy-unresolved" }];

  function withhold(at: Location, reason: Reason): void {
    withheld.push({ at, reason });
  }

  function checkContent(
    at: Location,
    provenance: Provenance,
    decision: ContentReview | undefined,
    requireSpans: boolean,
  ): void {
    if (
      provenance?.status === undefined ||
      (requireSpans && !provenance.spans?.some((span) => span.trim().length > 0))
    ) {
      withhold(at, "missing-provenance");
    }
    if (provenance?.status === "private-source") withhold(at, "private-source");
    if (decision?.provenance !== "confirmed") withhold(at, "unconfirmed-provenance");

    if (decision?.prose === "verbatim") withhold(at, "verbatim-prose");
    else if (decision?.prose !== "reviewed-original" && decision?.prose !== "reviewed-paraphrased") {
      withhold(at, "unreviewed-prose");
    }
  }

  function inspect(version: Version, at: Location, ancestors: ReadonlySet<string>): void {
    if (--remaining < 0) throw exhausted;
    const id = versionId(version);
    if (ancestors.has(id)) {
      withhold(at, "invalid-lock");
      return;
    }

    const active = new Set(ancestors);
    active.add(id);
    const impl = version.implementation;
    // Both proposals require at least L2. Keep their disagreement visible to the household.
    const declared = impl.maturity ?? null;
    const meetsL2 = declared === null ? null : declared === "L2" || declared === "L3";
    const meetsL3 = declared === null ? null : declared === "L3";
    maturity.push({ at, declared, meetsL2, meetsL3 });
    if (meetsL2 === null) withhold(at, "unclassified-maturity");
    else if (!meetsL2) withhold(at, "below-l2");

    // A node id must identify a single reviewed step. Graph diagnostics may contain prose.
    if (graphIssues(impl).length > 0) withhold(at, "invalid-recipe-graph");

    let evidence: VersionReview | undefined;
    try {
      const candidate = source.review(id);
      if (candidate?.version === id) {
        // Later child lookups can mutate the caller's review, including nested decisions.
        const { nodes, content, media } = candidate;
        evidence = structuredClone({
          version: id,
          ...(nodes === undefined ? {} : { nodes: new Map(nodes) }),
          ...(content === undefined ? {} : { content }),
          ...(media === undefined ? {} : { media }),
        });
      }
    } catch {
      // Resolver diagnostics may contain private source material.
    }
    if (evidence === undefined) withhold(at, "review-unavailable");

    checkContent(at, impl.provenance, evidence?.content, false);

    const media = evidence?.media;
    if (media === undefined) withhold(at, "unknown-media-inventory");
    else {
      for (const [index, item] of media.entries()) {
        const here: Location = [...at, "media", index];
        if (item.rights !== "confirmed") withhold(here, "missing-media-rights");
        if (item.attribution !== "confirmed" && item.attribution !== "not-required") {
          withhold(here, "missing-media-attribution");
        }
      }
    }

    const resolution = { opaque: false };
    const versions = new Map<string, Version>([[id, version]]);
    const children: { version: Version; at: Location }[] = [];

    const keys = new Map(usesIn(impl).map(({ at, use }) => [use, at]));
    function child(use: ReturnType<typeof usesIn>[number]["use"], location: Location): void {
      const pin = use.select;
      const key = keys.get(use);
      if ("buy" in pin) return;
      const here: Location = [...location, "child"];
      const locked = key !== undefined && Object.hasOwn(version.lock, key) ? version.lock[key] : undefined;
      if (locked === undefined) {
        withhold(here, "unresolved-child");
        return;
      }

      try {
        const result = source.resolve(locked);
        if (result?.visibility !== "shared") {
          resolution.opaque = true;
          withhold(here, result?.visibility === "private" ? "private-child" : "unresolved-child");
          return;
        }
        // Later callbacks must not change the contents of a Version whose Lock we checked.
        const resolved = structuredClone(result.version);
        if (versionId(resolved) !== locked) {
          resolution.opaque = true;
          withhold(here, "unresolved-child");
          return;
        }
        if (resolved.implementation.id !== pin.implementation) {
          withhold(here, "unresolved-child");
          return;
        }

        versions.set(locked, resolved);
        children.push({ version: resolved, at: here });
      } catch {
        resolution.opaque = true;
        withhold(here, "unresolved-child");
      }
    }

    for (const [index, node] of impl.nodes.entries()) {
      const here: Location = [...at, "node", index];
      checkContent(here, node.provenance, evidence?.nodes?.get(node.id), true);

      if (node.kind === "use") child(node, here);
      if (node.kind === "choice") {
        for (const [ordinal, name] of Object.keys(node.options).sort(compareCodeUnits).entries()) {
          const option = node.options[name];
          if (option !== undefined && "select" in option) {
            child(option, [...here, "option", ordinal]);
          }
        }
      }
      if (node.kind === "op") {
        for (const [ordinal, storage] of (node.storage ?? []).entries()) {
          for (const direction of ["enter", "exit"] satisfies ("enter" | "exit")[]) {
            const step = storage[direction];
            if (step !== undefined) {
              checkContent(
                [...here, "storage", ordinal, direction],
                step.provenance,
                evidence?.nodes?.get(node.id),
                true,
              );
            }
          }
        }
      }
    }

    for (const [index, key] of Object.keys(impl.outputs).sort(compareCodeUnits).entries()) {
      const output = impl.outputs[key];
      if (output === undefined) continue;
      const here: Location = [...at, "output", index];
      if (output.provenance?.status === "private-source") withhold(here, "private-source");
      for (const [ordinal, conversion] of (output.conversions ?? []).entries()) {
        if (conversion.provenance?.status === "private-source")
          withhold([...here, "conversion", ordinal], "private-source");
      }
      for (const [ordinal, storage] of (output.storage ?? []).entries()) {
        for (const direction of ["enter", "exit"] satisfies ("enter" | "exit")[]) {
          const step = storage[direction];
          if (step !== undefined) {
            checkContent([...here, "storage", ordinal, direction], step.provenance, evidence?.content, true);
          }
        }
      }
    }

    // The lock cannot be validated in full across a privacy boundary.
    if (resolution.opaque) withhold(at, "unchecked-lock");
    else if (lockIssues(version, versions).length > 0) withhold(at, "invalid-lock");

    for (const nested of children) {
      try {
        inspect(nested.version, nested.at, active);
      } catch (error) {
        if (error === exhausted) throw error;
        withhold(nested.at, "review-unavailable");
      }
    }
  }

  try {
    inspect(structuredClone(selected), [], new Set<string>());
  } catch {
    withhold([], "review-unavailable");
  }
  return { withheld, review, maturity };
}
