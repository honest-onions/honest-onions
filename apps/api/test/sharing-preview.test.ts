import { describe, expect, it } from "vitest";
import { localReferenceId, FORMAT, Version, versionId } from "@honestonions/recipe-schema";
import { previewCommons, type CommonsSample } from "../src/commons-preview.ts";
import { type ContentReview, type ReviewSource, type VersionReview, sharingPreview } from "../src/sharing-preview.ts";

const secret = "private-source-marker";
const confirmed: ContentReview = {
  provenance: "confirmed",
  prose: "reviewed-original",
};

function recipe(id: string, child?: Version): Version {
  const provenance = { status: "original", spans: [secret] };
  return Version.parse({
    format: FORMAT,
    parents: [],
    meta: { author: secret, message: secret },
    lock: child === undefined ? {} : { component: versionId(child) },
    implementation: {
      id,
      name: secret,
      maturity: "L3",
      provenance: { ...provenance, note: secret, url: secret },
      produces: [{ port: "out", product: localReferenceId("p", "result") }],
      params: {},
      nodes: [
        child === undefined
          ? { kind: "op", id: "component", technique: localReferenceId("t", "mix"), text: secret, provenance }
          : {
              kind: "use",
              id: "component",
              product: localReferenceId("p", "result"),
              qty: "1 g",
              measured: "after",
              select: { implementation: child.implementation.id },
              provenance,
            },
      ],
      outputs: { out: { from: "component" } },
    },
  });
}

function reviewed(version: string): VersionReview {
  return { version, content: confirmed, nodes: new Map([["component", confirmed]]), media: [] };
}

const source: ReviewSource = { review: reviewed, resolve: () => undefined };

describe("household sharing preview", () => {
  it("keeps the L2 versus L3 question open even with complete review evidence", () => {
    const root = recipe("root");
    for (const maturity of ["L2", "L3"]) {
      const selected = Version.parse({
        ...root,
        implementation: { ...root.implementation, maturity },
      });
      expect(sharingPreview(selected, source)).toEqual({
        withheld: [],
        review: [{ at: [], reason: "maturity-policy-unresolved" }],
        maturity: [{ at: [], declared: maturity, meetsL2: true, meetsL3: maturity === "L3" }],
      });
    }
  });

  it("withholds missing node spans and unreviewed prose independently", () => {
    const root = recipe("root");
    const selected = Version.parse({
      ...root,
      implementation: {
        ...root.implementation,
        nodes: [{ kind: "op", id: "component", technique: localReferenceId("t", "mix"), text: secret }],
      },
    });
    const report = sharingPreview(selected, {
      ...source,
      review: (id) => ({ ...reviewed(id), nodes: new Map() }),
    });
    expect(report.withheld).toEqual([
      { at: ["node", 0], reason: "missing-provenance" },
      { at: ["node", 0], reason: "unconfirmed-provenance" },
      { at: ["node", 0], reason: "unreviewed-prose" },
    ]);
  });

  it("stops at a nested private child and exposes only its structural location", () => {
    const leaf = recipe("hidden");
    const middle = recipe("middle", leaf);
    const root = recipe("root", middle);
    const report = sharingPreview(root, {
      ...source,
      resolve: (id) => {
        if (id === versionId(middle)) return { version: middle, visibility: "shared" };
        if (id === versionId(leaf)) return { visibility: "private" };
        return undefined;
      },
    });
    expect(report.withheld).toEqual([
      { at: ["node", 0, "child", "node", 0, "child"], reason: "private-child" },
      { at: ["node", 0, "child"], reason: "unchecked-lock" },
    ]);
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain(versionId(leaf));
  });

  it("checks the selected Version as it was before the review callback", () => {
    const selected = recipe("root");
    const provenance = selected.implementation.nodes[0]!.provenance!;
    provenance.status = "private-source";
    const report = sharingPreview(selected, {
      ...source,
      review: (id) => {
        provenance.status = "original";
        return reviewed(id);
      },
    });
    expect(provenance.status).toBe("original");
    expect(report.withheld).toEqual([{ at: ["node", 0], reason: "private-source" }]);
  });

  it("reports private provenance inside an otherwise shared child", () => {
    const base = recipe("nested");
    const leaf = Version.parse({
      ...base,
      implementation: {
        ...base.implementation,
        nodes: [
          {
            kind: "op",
            id: "component",
            technique: localReferenceId("t", "mix"),
            text: secret,
            provenance: { status: "private-source", spans: [secret], note: secret },
          },
        ],
      },
    });
    const report = sharingPreview(recipe("root", leaf), {
      ...source,
      resolve: () => ({ version: leaf, visibility: "shared" }),
    });
    expect(report.withheld).toEqual([{ at: ["node", 0, "child", "node", 0], reason: "private-source" }]);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("rejects another Version of the same Implementation and suppresses resolver errors", () => {
    const leaf = recipe("nested");
    const root = recipe("root", leaf);
    const other = Version.parse({ ...leaf, meta: { message: "another revision" } });
    const resolvers: ReviewSource["resolve"][] = [
      () => ({ version: other, visibility: "shared" }),
      () => {
        throw new Error(secret);
      },
    ];
    for (const resolve of resolvers) {
      const report = sharingPreview(root, { ...source, resolve });
      expect(report.withheld).toContainEqual({
        at: ["node", 0, "child"],
        reason: "unresolved-child",
      });
      expect(JSON.stringify(report)).not.toContain(secret);
    }
  });

  it("does not accept a stale review or verbatim prose", () => {
    const root = recipe("root");
    const stale = sharingPreview(root, { ...source, review: () => reviewed(versionId(recipe("elsewhere"))) });
    expect(stale.withheld).toContainEqual({ at: [], reason: "review-unavailable" });
    const report = sharingPreview(root, {
      ...source,
      review: (id) => ({ ...reviewed(id), content: { ...confirmed, prose: "verbatim" } }),
    });
    expect(report.withheld).toEqual([{ at: [], reason: "verbatim-prose" }]);
  });

  it("requires independent media rights and attribution decisions", () => {
    const report = sharingPreview(recipe("root"), {
      ...source,
      review: (id) => ({
        ...reviewed(id),
        media: [{ attribution: "confirmed" }, { rights: "confirmed" }],
      }),
    });
    expect(report.withheld).toEqual([
      { at: ["media", 0], reason: "missing-media-rights" },
      { at: ["media", 1], reason: "missing-media-attribution" },
    ]);
  });

  it("withholds uncertain evidence without exposing metadata or exception messages", () => {
    const root = recipe("root");
    const report = sharingPreview(root, {
      ...source,
      review: () => {
        throw new Error(`${secret} ${versionId(root)}`);
      },
    });
    expect(report.withheld).toContainEqual({ at: [], reason: "review-unavailable" });
    expect(report.withheld).toContainEqual({ at: [], reason: "unknown-media-inventory" });
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain(versionId(root));
  });
});

function withChoice(leaf: Version): Version {
  const base = recipe("root");
  return Version.parse({
    ...base,
    lock: { "component:other": versionId(leaf) },
    implementation: {
      ...base.implementation,
      nodes: [
        {
          id: "component",
          kind: "choice",
          default: "basic",
          options: {
            basic: { product: localReferenceId("p", "result") },
            other: {
              product: localReferenceId("p", "result"),
              qty: "1 g",
              measured: "after",
              select: { implementation: leaf.implementation.id },
            },
          },
          provenance: { status: "original", spans: [secret] },
        },
      ],
    },
  });
}

it("withholds even an unselected private option and never reads its contents", () => {
  const leaf = recipe("hidden");
  const root = withChoice(leaf);
  let accessed = false;
  const report = sharingPreview(root, {
    ...source,
    resolve: () => ({
      visibility: "private",
      get version() {
        accessed = true;
        return leaf;
      },
    }),
  });
  expect(accessed).toBe(false);
  expect(report.withheld).toContainEqual({ at: ["node", 0, "option", 1, "child"], reason: "private-child" });
  expect(report.maturity).toEqual([{ at: [], declared: "L3", meetsL2: true, meetsL3: true }]);
  expect(JSON.stringify(report)).not.toContain(secret);
});

it("flags private conversions even with a positive Version review", () => {
  const base = recipe("root");
  const selected = Version.parse({
    ...base,
    implementation: {
      ...base.implementation,
      outputs: {
        out: {
          from: "component",
          conversions: [{ qty: "1 g", equals: "1 mL", provenance: { status: "private-source", note: secret } }],
        },
      },
    },
  });
  expect(sharingPreview(selected, source).withheld).toEqual([
    { at: ["output", 0, "conversion", 0], reason: "private-source" },
  ]);
});

it("cannot distinguish an unavailable child from a resolver error", () => {
  const root = recipe("root", recipe("hidden"));
  const missing = sharingPreview(root, source);
  const failed = sharingPreview(root, {
    ...source,
    resolve: () => {
      throw new Error(secret);
    },
  });
  expect(failed).toEqual(missing);
  expect(failed.withheld).toContainEqual({ at: [], reason: "unchecked-lock" });
  expect(failed.withheld).not.toContainEqual({ at: [], reason: "invalid-lock" });
});

it("reports an incomplete lock even if another use of the same Version resolved", () => {
  const leaf = recipe("hidden");
  const base = recipe("root", leaf);
  const ref = versionId(leaf);
  const selected = Version.parse({
    ...base,
    lock: { component: ref, second: ref },
    implementation: {
      ...base.implementation,
      nodes: [...base.implementation.nodes, { ...base.implementation.nodes[0], id: "second" }],
    },
  });
  let calls = 0;
  const report = sharingPreview(selected, {
    ...source,
    resolve: () => (++calls === 1 ? { visibility: "shared", version: leaf } : undefined),
  });
  expect(report.withheld).toContainEqual({ at: [], reason: "unchecked-lock" });
  expect(report.withheld).toContainEqual({ at: ["node", 1, "child"], reason: "unresolved-child" });
});

it("reports an unchecked lock if a repeated lookup returns the wrong Version", () => {
  const leaf = recipe("hidden");
  const other = Version.parse({ ...leaf, meta: { message: "different" } });
  const base = recipe("root", leaf);
  const ref = versionId(leaf);
  const selected = Version.parse({
    ...base,
    lock: { component: ref, second: ref },
    implementation: {
      ...base.implementation,
      nodes: [...base.implementation.nodes, { ...base.implementation.nodes[0], id: "second" }],
    },
  });
  let calls = 0;
  const report = sharingPreview(selected, {
    ...source,
    resolve: () => ({ visibility: "shared", version: ++calls === 1 ? leaf : other }),
  });
  expect(report.withheld).toContainEqual({ at: [], reason: "unchecked-lock" });
  expect(report.withheld).toContainEqual({ at: ["node", 1, "child"], reason: "unresolved-child" });
});

it("checks and visits the same resolved Version", () => {
  const leaf = recipe("child");
  const other = recipe("other");
  let reads = 0;
  const seen: string[] = [];
  const report = sharingPreview(recipe("root", leaf), {
    review: (id) => {
      seen.push(id);
      return reviewed(id);
    },
    resolve: () => ({
      visibility: "shared",
      get version() {
        return ++reads === 1 ? leaf : other;
      },
    }),
  });
  expect(report.withheld).toEqual([]);
  expect(reads).toBe(1);
  expect(seen).toContain(versionId(leaf));
  expect(seen).not.toContain(versionId(other));
});

describe("offline commons preview", () => {
  const leaf = recipe("base");
  const selected = recipe("root", leaf);
  const shared: ReviewSource = {
    ...source,
    resolve: (id) => (id === versionId(leaf) ? { visibility: "shared", version: leaf } : undefined),
  };
  const sample: CommonsSample = {
    version: versionId(selected),
    recipe: {
      title: "Cloud pudding",
      canonicalUrl: "https://example.org/recipes/cloud",
      attribution: { name: "Ada Cook" },
      componentIds: ["base"],
    },
    components: new Map([
      ["base", { ingredients: [{ quantity: "1/2 [cup_us]", name: "milk" }], steps: ["Warm the milk."] }],
    ]),
  };

  it("renders only the approved sample and keeps unresolved policy in the household report", async () => {
    const result = previewCommons(selected, shared, sample);
    expect(result.sharing).toEqual({
      withheld: [],
      review: [{ at: [], reason: "maturity-policy-unresolved" }],
      maturity: [
        { at: [], declared: "L3", meetsL2: true, meetsL3: true },
        { at: ["node", 0, "child"], declared: "L3", meetsL2: true, meetsL3: true },
      ],
    });
    expect(result.status).toBe("preview");
    if (result.status !== "preview") throw new Error("Missing sample page");
    const html = await result.page.text();
    expect(html).toContain("<p>By Ada Cook</p>");
    expect(html).toContain("<li>½ cup milk</li>");
    expect(html).toContain('"recipeIngredient":["½ cup milk"]');
    for (const withheld of [secret, versionId(selected), versionId(leaf), "maturity-policy-unresolved", "L3"]) {
      expect(html).not.toContain(withheld);
    }
  });

  it.each(["L0", "L1", undefined] as const)("withholds a selection with maturity %s under both proposals", (level) => {
    const root = recipe("root");
    if (level === undefined) delete root.implementation.maturity;
    else root.implementation.maturity = level;
    if (level === "L0") root.implementation.raw_ingredients = [secret];
    const result = previewCommons(root, source, { ...sample, version: versionId(root) });
    expect(result.status).toBe("withheld");
    expect(result).not.toHaveProperty("page");
    expect(result.sharing.withheld).toEqual([
      { at: [], reason: level === undefined ? "unclassified-maturity" : "below-l2" },
    ]);
    const meets = level === undefined ? null : false;
    expect(result.sharing.maturity).toEqual([{ at: [], declared: level ?? null, meetsL2: meets, meetsL3: meets }]);
  });

  it.each(["L1", "L2"] as const)("compares a locked %s option even when it is not the default", (level) => {
    const child = recipe("base");
    child.implementation.maturity = level;
    const root = withChoice(child);
    const result = previewCommons(
      root,
      { ...source, resolve: () => ({ visibility: "shared", version: child }) },
      { ...sample, version: versionId(root) },
    );
    const at = ["node", 0, "option", 1, "child"];
    expect(result.status).toBe(level === "L1" ? "withheld" : "preview");
    expect(result.sharing).toEqual({
      withheld: level === "L1" ? [{ at, reason: "below-l2" }] : [],
      review: [{ at: [], reason: "maturity-policy-unresolved" }],
      maturity: [
        { at: [], declared: "L3", meetsL2: true, meetsL3: true },
        { at, declared: level, meetsL2: level === "L2", meetsL3: false },
      ],
    });
  });

  it("cannot reuse one node review for two steps with the same id", () => {
    const child = recipe("base");
    const first = child.implementation.nodes[0];
    if (first?.kind !== "op") throw new Error("Expected a step");
    child.implementation.nodes.push({ ...first, text: "Different prose." });
    const root = recipe("root", child);
    const result = previewCommons(
      root,
      { ...source, resolve: () => ({ visibility: "shared", version: child }) },
      { ...sample, version: versionId(root) },
    );
    expect(result.status).toBe("withheld");
    expect(result.sharing.withheld).toEqual([{ at: ["node", 0, "child"], reason: "invalid-recipe-graph" }]);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("preserves the review of a later step while resolving an earlier pin", () => {
    const root = recipe("root", leaf);
    root.implementation.nodes.push({ ...leaf.implementation.nodes[0]!, id: "finish" });
    const pending = { ...confirmed };
    pending.prose = "verbatim";
    const nodes = new Map([
      ["component", confirmed],
      ["finish", pending],
    ]);
    const result = previewCommons(
      root,
      {
        review: (id) => ({ ...reviewed(id), nodes }),
        resolve: () => {
          pending.prose = "reviewed-original";
          return { visibility: "shared", version: leaf };
        },
      },
      { ...sample, version: versionId(root) },
    );
    expect(pending.prose).toBe("reviewed-original");
    expect(result.status).toBe("withheld");
    expect(result.sharing.withheld).toEqual([{ at: ["node", 1], reason: "verbatim-prose" }]);
    expect(result).not.toHaveProperty("page");
  });

  it("keeps the approved title and steps if a review callback edits the sample", async () => {
    const input = structuredClone(sample);
    const result = previewCommons(
      selected,
      {
        ...shared,
        review: (id) => {
          input.recipe.title = secret;
          input.components.get("base")!.steps[0] = secret;
          return reviewed(id);
        },
      },
      input,
    );
    if (result.status !== "preview") throw new Error("Missing sample page");
    const html = await result.page.text();
    expect(html).not.toContain(secret);
    expect(html).toContain("<h1>Cloud pudding</h1>");
    expect(html).toContain("<li>Warm the milk.</li>");
  });

  it("withholds private node provenance even if a callback edits the resolved child during review", () => {
    const child = recipe("base");
    const provenance = child.implementation.nodes[0]!.provenance!;
    provenance.status = "private-source";
    const childId = versionId(child);
    const root = recipe("root", child);
    const result = previewCommons(
      root,
      {
        resolve: () => ({ visibility: "shared", version: child }),
        review: (id) => {
          if (id === childId) provenance.status = "original";
          return reviewed(id);
        },
      },
      { ...sample, version: versionId(root) },
    );
    expect(provenance.status).toBe("original");
    expect(result.status).toBe("withheld");
    expect(result.sharing.withheld).toEqual([{ at: ["node", 0, "child", "node", 0], reason: "private-source" }]);
    expect(result).not.toHaveProperty("page");
  });

  it("reports a private locked child even if the sample is unreadable", () => {
    const result = previewCommons(
      selected,
      { ...source, resolve: () => ({ visibility: "private" }) },
      {
        ...sample,
        get recipe(): CommonsSample["recipe"] {
          throw new Error("Unexpected sample read");
        },
      },
    );
    expect(result.status).toBe("withheld");
    expect(result.sharing.withheld).toContainEqual({ at: ["node", 0, "child"], reason: "private-child" });
    expect(result).not.toHaveProperty("page");
  });

  it("returns no page or exception details if the sample cannot be read", () => {
    const result = previewCommons(selected, shared, {
      ...sample,
      get recipe(): CommonsSample["recipe"] {
        throw new Error(secret);
      },
    });
    expect(result.status).toBe("sample-unavailable");
    expect(result.sharing.withheld).toEqual([]);
    expect(result).not.toHaveProperty("page");
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("does not apply a sample to another Version of the same Implementation", () => {
    const revision = Version.parse({ ...selected, meta: { message: "new revision" } });
    const result = previewCommons(revision, shared, sample);
    expect(result.sharing.withheld).toEqual([]);
    expect(result.status).toBe("sample-mismatch");
    expect(result).not.toHaveProperty("page");
  });

  it("binds the sample to the Version reviewed even if a callback changes the selection", () => {
    const revision = Version.parse({ ...selected, meta: { message: "new revision" } });
    const result = previewCommons(
      revision,
      {
        ...shared,
        review: (id) => {
          revision.meta = selected.meta;
          return reviewed(id);
        },
      },
      sample,
    );
    expect(result.status).toBe("sample-mismatch");
    expect(result).not.toHaveProperty("page");
  });

  it("never fills a missing sample component from a reviewed household Version", () => {
    const result = previewCommons(selected, shared, { ...sample, components: new Map() });
    expect(result.sharing.withheld).toEqual([]);
    expect(result.status).toBe("sample-unavailable");
    expect(result).not.toHaveProperty("page");
  });
});
