import { afterEach, describe, expect, it, vi } from "vitest";
import {
  localReferenceId,
  FORMAT,
  Implementation,
  Ref,
  Version,
  canonicalJson,
  versionId,
} from "@honestonions/recipe-schema";
import {
  MirrorPreviewTooLarge,
  type MirrorSnapshot,
  previewMirror,
  previewMirrorExport,
} from "../src/mirror-preview.ts";
import { exportMirror } from "../src/mirror.ts";
import { moveRef, moveRefIn, putVersion, putVersionIn } from "../src/objects.ts";

vi.mock("../src/objects.ts", () => ({
  putVersion: vi.fn(),
  putVersionIn: vi.fn(),
  moveRef: vi.fn(),
  moveRefIn: vi.fn(),
}));

function bread(flour = "500 g", water = "350 g", parents: string[] = []): Version {
  const implementation = Implementation.parse({
    id: "bread",
    params: { servings: { kind: "scale", default: "4 {serving}" } },
    produces: [{ port: "loaf", product: localReferenceId("p", "bread") }],
    nodes: [
      { id: "flour", kind: "input", product: localReferenceId("p", "flour"), qty: flour },
      { id: "water", kind: "input", product: localReferenceId("p", "water"), qty: water },
      { id: "mix", kind: "op", technique: localReferenceId("t", "mix"), in: ["flour", "water"], text: "Mix." },
    ],
    outputs: { loaf: { from: "mix" } },
  });
  return Version.parse({ format: FORMAT, implementation, lock: {}, parents });
}

const object = (version: Version) => ({ id: versionId(version), version });
const base = object(bread());
const edited = bread("600 g");
const proposed = object(bread("600 g", "350 g", [base.id]));
const local = object(bread("550 g", "350 g", [base.id]));
const missing = versionId(bread("900 g"));
const ref = (target: string, seq = 1, name = "bread") => Ref.parse({ name, target, seq });
const exported = ref(base.id);

function snapshot(head = base): MirrorSnapshot {
  return {
    objects: head.id === base.id ? [base] : [base, head],
    refs: [{ exported, current: ref(head.id, head.id === base.id ? 1 : 2) }],
  };
}

function file(version: unknown = edited, claim: unknown = exported, proposedId?: string): string {
  return JSON.stringify({ base: claim, version, proposedId }, undefined, 2);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("mirror return preview", () => {
  it("recognizes canonical content despite formatting and omitted defaults", () => {
    const version = {
      ...base.version,
      implementation: { ...base.version.implementation, tags: [] },
    };
    const raw = file(version, exported, base.id);
    expect(previewMirror([raw], snapshot())).toEqual([
      {
        status: "unchanged",
        name: exported.name,
        baseId: base.id,
        currentId: base.id,
        proposedId: base.id,
        diff: { changes: [], order: [], lineage: [] },
        conflicts: [],
      },
    ]);
  });

  it("computes the child identity locally and shows the ingredient change", () => {
    const result = previewMirror([file()], snapshot());
    expect(result).toMatchObject([
      {
        status: "proposed",
        proposedId: proposed.id,
        conflicts: [],
        diff: {
          changes: [
            {
              change: "changed",
              entity: { type: "node", node: "flour" },
              fields: { qty: { from: "500 g", to: "600 g" } },
            },
          ],
        },
      },
    ]);
    expect(previewMirror([file(edited, exported, proposed.id)], snapshot())).toEqual(result);
    expect(proposed.id).not.toBe(versionId(edited));
  });

  it("reports conflicting stale edits with the local ref as ours", () => {
    expect(previewMirror([file()], snapshot(local))).toMatchObject([
      {
        status: "stale",
        baseId: base.id,
        currentId: local.id,
        proposedId: proposed.id,
        conflicts: [
          {
            class: "edit-edit",
            entity: { node: "flour" },
            field: "qty",
            base: "500 g",
            ours: "550 g",
            theirs: "600 g",
          },
        ],
      },
    ]);
  });

  it("distinguishes a clean stale merge from a current proposal", () => {
    const head = object(bread("500 g", "360 g", [base.id]));
    expect(previewMirror([file()], snapshot(head))).toMatchObject([{ status: "stale", conflicts: [] }]);
    expect(previewMirror([file(base.version)], snapshot(head))).toMatchObject([{ status: "unchanged" }]);
  });

  it("detects a ref that moved away and returned to its exported target", () => {
    const state = { objects: [base], refs: [{ exported, current: ref(base.id, 3) }] };
    expect(previewMirror([file()], state)).toMatchObject([{ status: "stale", conflicts: [] }]);
  });

  it("accepts verified ancestry through multiple local Versions", () => {
    const head = object(bread("560 g", "350 g", [local.id]));
    const state = { objects: [head, base, local], refs: [{ exported, current: ref(head.id, 3) }] };
    expect(previewMirror([file()], state)).toMatchObject([{ status: "stale", currentId: head.id }]);
  });

  it("rejects forged object, proposed, and declared base hashes", () => {
    const forged = { ...snapshot(), objects: [{ id: base.id, version: edited }] };
    expect(() => previewMirror([file()], forged)).toThrow(/hash mismatch/);
    expect(() => previewMirror([file(edited, exported, base.id)], snapshot())).toThrow(/hash mismatch/);
    expect(() => previewMirror([file(edited, ref(local.id))], snapshot(local))).toThrow(/Declared base/);
    expect(() => previewMirror([file(edited, ref(base.id, 2))], snapshot())).toThrow(/Declared base/);
    expect(() => previewMirror([file(edited, ref(base.id, 1, "other"))], snapshot())).toThrow(/Unknown ref/);
  });

  it("rejects unknown heads, unrelated history and unknown ancestors", () => {
    const unknown = { objects: [base], refs: [{ exported, current: ref(missing, 2) }] };
    expect(() => previewMirror([file()], unknown)).toThrow(/Unknown Version/);
    expect(() => previewMirror([file()], snapshot(object(bread("570 g"))))).toThrow(/ancestor/);
    const orphan = object(bread("570 g", "350 g", [missing]));
    expect(() => previewMirror([file()], snapshot(orphan))).toThrow(/Unknown parent/);
  });

  it("verifies the exported parent list even when another parent is known", () => {
    const changed = { ...edited, parents: [local.id] };
    expect(() => previewMirror([file(changed)], snapshot(local))).toThrow(/parent claims/);
    expect(() => previewMirror([file({ ...edited, parents: [missing] })], snapshot())).toThrow(/Unknown parent/);
    expect(() => previewMirror([file({ ...edited, parents: [base.id, base.id] })], snapshot())).toThrow();
  });

  it("rejects duplicate object, ref and Implementation claims", () => {
    const state = snapshot();
    expect(() => previewMirror([file()], { ...state, objects: [base, base] })).toThrow(/Duplicate object/);
    expect(() => previewMirror([file()], { ...state, refs: [...state.refs, ...state.refs] })).toThrow(/Duplicate ref/);
    expect(() => previewMirror([file(), file()], state)).toThrow(/Duplicate mirror ref/);
    const other = ref(base.id, 1, "other");
    const refs = [...state.refs, { exported: other, current: other }];
    expect(() => previewMirror([file(), file(edited, other)], { ...state, refs })).toThrow(/Duplicate Implementation/);
  });

  it("rejects a changed Implementation identity and duplicate node ids", () => {
    const impl = edited.implementation;
    const renamed = { ...edited, implementation: { ...impl, id: "rolls" } };
    expect(() => previewMirror([file(renamed)], snapshot())).toThrow(/Implementation id/);
    const duplicate = { ...edited, implementation: { ...impl, nodes: [...impl.nodes, ...impl.nodes] } };
    expect(() => previewMirror([file(duplicate)], snapshot())).toThrow();
  });

  it("parses raw JSON strictly before validating the envelope and Version", () => {
    const raw = file();
    for (const bad of [
      "{",
      "[]",
      "{}",
      file({}),
      raw + " trailing",
      raw.replace('"seq": 1', '"seq": 1, "seq": 1'),
      raw.replace('"seq": 1', '"seq": 1.0'),
      raw.replace('"seq": 1', '"seq": 9007199254740992'),
      raw.replace('"Mix."', '"\\ud800"'),
      raw.replace('"Mix."', '"e\\u0301"'),
      raw.replace('"Mix."', "null"),
    ]) {
      expect(() => previewMirror([bad], snapshot())).toThrow();
    }
  });

  it("rejects a Lock entry for a plain ingredient", () => {
    expect(() => previewMirror([file({ ...edited, lock: { flour: base.id } })], snapshot())).toThrow(/no use pins/);
  });

  it("never publishes synthetic Versions, mutates snapshots, writes objects or refs, or requests a remote", () => {
    const remote = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Unexpected network request");
    });
    const state = snapshot(local);
    const before = canonicalJson(state);
    const result = previewMirror([file()], state);
    expect(previewMirror([file()], state)).toEqual(result);
    const files = exportMirror(new Map([["bread", base.id]]), new Map([[base.id, base.version]]));
    const edits = files.map(({ path, contents }) => ({ path, contents: contents.replace("500 g", "600 g") }));
    const input = canonicalJson(edits);
    expect(previewMirrorExport(edits, state)).toEqual(result);
    expect(canonicalJson(edits)).toBe(input);
    expect(canonicalJson(state)).toBe(before);
    expect(state.objects.some((entry) => entry.id === proposed.id)).toBe(false);
    expect(Object.keys(result[0] ?? {}).sort()).toEqual([
      "baseId",
      "conflicts",
      "currentId",
      "diff",
      "name",
      "proposedId",
      "status",
    ]);

    // A previous preview must never make its synthetic child a known parent.
    const forged = file({ ...edited, parents: [proposed.id] });
    expect(() => previewMirror([forged], state)).toThrow(/Unknown parent/);
    expect(canonicalJson(state)).toBe(before);
    for (const write of [putVersion, putVersionIn, moveRef, moveRefIn]) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(remote).not.toHaveBeenCalled();
  });
});

describe("preview of exported mirror files", () => {
  const original = exportMirror(new Map([["bread", base.id]]), new Map([[base.id, base.version]]))[0]!;
  const changed = { ...original, contents: original.contents.replace("500 g", "600 g") };

  it("round-trips the actual export and resolves an edit against the original branch", () => {
    const branch = ref(base.id, 4, "family/loaves");
    const state = { objects: [base], refs: [{ exported: branch, current: branch }] };
    expect(previewMirrorExport([original], state)).toEqual(previewMirror([file(base.version, branch)], state));
    expect(previewMirrorExport([changed], state)).toEqual(previewMirror([file(edited, branch)], state));
    expect(previewMirrorExport([changed], state)).toMatchObject([
      { name: branch.name, status: "proposed", proposedId: proposed.id },
    ]);
  });

  it("bounds arrays and maps before validating or comparing a stale edit", () => {
    const limits = { maxEntries: 80, maxListLength: 64, maxOwnerLength: 256, maxCompetingLines: 100 };
    const names = Array.from({ length: 33 }, (_, i) => `extra${i}`);
    const { implementation } = edited;
    const [flour, water, mix] = implementation.nodes;
    const file = (extra: object) => ({
      path: original.path,
      contents: JSON.stringify({ ...edited, implementation: { ...implementation, ...extra }, versionId: base.id }),
    });
    const outputs = { ...implementation.outputs, ...Object.fromEntries(names.map((name) => [name, { from: "mix" }])) };
    const settings = Object.fromEntries(names.map((name) => [name, "value"]));
    const options = Object.fromEntries(names.map((name) => [name, {}]));
    const choice = { kind: "choice", id: "pick", default: "extra0", options };
    expect(previewMirrorExport([file({ outputs })], snapshot(local))).toMatchObject([{ status: "stale" }]);
    for (const edit of [
      { outputs },
      { tags: names },
      { nodes: [flour, water, { ...mix, settings }] },
      { nodes: [...implementation.nodes, choice] },
    ]) {
      expect(() => previewMirrorExport([file(edit)], snapshot(local), limits)).toThrow(MirrorPreviewTooLarge);
    }
  });

  it("bounds repeated recipe entities and their owners without mistaking provenance for recipe fields", () => {
    const limits = { maxEntries: 100, maxListLength: 2, maxOwnerLength: 5, maxCompetingLines: 100 };
    const { implementation } = edited;
    const [flour, water, mix] = implementation.nodes;
    const review = (extra: object) => {
      const contents = JSON.stringify({
        ...edited,
        implementation: { ...implementation, ...extra },
        versionId: base.id,
      });
      return previewMirrorExport([{ path: original.path, contents }], snapshot(), limits);
    };
    const storage = ["one", "two", "three"];
    const outputs = { longer: { from: "mix" } };
    expect(review({ provenance: { storage, outputs } })).toMatchObject([{ status: "proposed" }]);
    // Even malformed entries must hit the size check before schema validation.
    for (const edit of [
      { produces: storage },
      { nodes: [flour, water, { ...mix, control: storage }] },
      { nodes: [flour, water, { ...mix, storage }] },
      { outputs: { loaf: { from: "mix", storage } } },
      { outputs },
      { produces: [{ ...implementation.produces[0], port: "longer" }] },
    ]) {
      expect(() => review(edit)).toThrow(MirrorPreviewTooLarge);
    }
  });

  it("counts each compared Version once and checks identifiers before comparing the recipe graphs", () => {
    // Each bread has 23 leaves: format, implementation ID, two param values,
    // two produced fields, 14 node values, one output, Lock and parents.
    const limits = { maxEntries: 46, maxListLength: 2, maxOwnerLength: 5, maxCompetingLines: 100 };
    expect(previewMirrorExport([changed], snapshot(), limits)).toMatchObject([{ status: "proposed" }]);
    expect(() => previewMirrorExport([changed], snapshot(), { ...limits, maxEntries: 45 })).toThrow(
      MirrorPreviewTooLarge,
    );
    expect(() => previewMirrorExport([changed], snapshot(), { ...limits, maxOwnerLength: 4 })).toThrow(
      MirrorPreviewTooLarge,
    );
    expect(() => previewMirrorExport([changed], snapshot(local), limits)).toThrow(MirrorPreviewTooLarge);
    expect(previewMirrorExport([changed], snapshot(local), { ...limits, maxEntries: 69 })).toMatchObject([
      { status: "stale" },
    ]);
  });

  it("preserves both merge parents in their exported order", () => {
    const merged = object(bread("575 g", "350 g", [local.id, proposed.id]));
    const branch = ref(merged.id, 3);
    const state = { objects: [merged, local, proposed, base], refs: [{ exported: branch, current: branch }] };
    const files = exportMirror(new Map([["bread", merged.id]]), new Map([[merged.id, merged.version]]));
    expect(previewMirrorExport(files, state)).toMatchObject([{ status: "unchanged", proposedId: merged.id }]);
    const reversed = { ...merged.version, versionId: merged.id, parents: [proposed.id, local.id] };
    expect(() => previewMirrorExport([{ ...files[0]!, contents: JSON.stringify(reversed) }], state)).toThrow(
      /parent claims changed/,
    );
  });

  it("reports stale conflicts and uses the exported sequence even when the head moved back", () => {
    expect(previewMirrorExport([changed], snapshot(local))).toEqual(previewMirror([file()], snapshot(local)));
    const state = { objects: [base], refs: [{ exported, current: ref(base.id, 3) }] };
    expect(previewMirrorExport([changed], state)).toMatchObject([{ status: "stale", conflicts: [] }]);
  });

  it.each(["kept", "discarded", "undone", "reused"])(
    "reports a refactor conflict only for a surviving first-parent split (%s)",
    (mode) => {
      const split = bread("500 g", "350 g", [base.id]);
      const extra = { id: "extra", kind: "input" as const, product: localReferenceId("p", "flour"), qty: "50 g" };
      split.implementation.nodes.push(extra);
      split.lineage = [{ kind: "split", from: ["flour"], to: ["flour", "extra"] }];
      const afterSplit = object(split);
      const parents = mode === "discarded" ? [base.id, afterSplit.id] : [afterSplit.id];
      const undo = object(bread("500 g", "350 g", parents));
      const objects = [base, afterSplit];
      if (mode !== "kept") objects.push(undo);
      if (mode === "reused") {
        const reusing = bread("500 g", "350 g", [undo.id]);
        reusing.implementation.nodes.push({ ...extra, qty: "20 g" });
        objects.push(object(reusing));
      }
      const current = ref(objects.at(-1)!.id, objects.length);
      const [review] = previewMirrorExport([changed], { objects, refs: [{ exported, current }] });
      expect(review?.status).toBe("stale");
      expect(review?.conflicts.map((conflict) => conflict.class)).toEqual(mode === "kept" ? ["refactor"] : []);
    },
  );

  it("rejects unknown, duplicate or ambiguous paths and mismatched exported identities", () => {
    const state = snapshot(local);
    const other = ref(local.id, 1, "other");
    const ambiguous = { ...state, refs: [...state.refs, { exported: other, current: other }] };
    expect(() => previewMirrorExport([changed], ambiguous)).toThrow(/Duplicate/);
    expect(() => previewMirrorExport([changed, changed], state)).toThrow(/Duplicate/);
    expect(() => previewMirrorExport([{ ...changed, path: "recipes/recipe-other.json" }], state)).toThrow(/path/);
    expect(() =>
      previewMirrorExport([{ ...changed, contents: changed.contents.replace(base.id, local.id) }], state),
    ).toThrow(/exported/);
    expect(() =>
      previewMirrorExport([{ ...changed, contents: changed.contents.replace('"bread"', '"rolls"') }], state),
    ).toThrow(/Implementation id/);
  });

  it("strictly parses the flat document and keeps Ref claims and header edits out of it", () => {
    for (const contents of [
      file(),
      changed.contents.replace("{", `{"versionId":"${base.id}",`),
      changed.contents.replace("{", `{"base":${JSON.stringify(exported)},`),
      changed.contents.replace("{", '{"meta":{"message":"rewritten"},'),
      changed.contents.replace('"Mix."', '"e\u0301"'),
      changed.contents.replace('"Mix."', "1.0"),
    ]) {
      expect(() => previewMirrorExport([{ ...changed, contents }], snapshot())).toThrow();
    }
  });

  it("checks Locks against the complete local history, including the edited Version", () => {
    const dinner = object(
      Version.parse({
        ...base.version,
        implementation: {
          ...base.version.implementation,
          id: "dinner",
          nodes: [
            {
              id: "mix",
              kind: "use",
              product: localReferenceId("p", "bread"),
              measured: "before",
              qty: "1 g",
              select: { implementation: "bread" },
            },
          ],
        },
        lock: { mix: base.id },
      }),
    );
    const files = exportMirror(
      new Map([
        ["dinner", dinner.id],
        ["bread", base.id],
      ]),
      new Map([
        [dinner.id, dinner.version],
        [base.id, base.version],
      ]),
    );
    const branch = ref(dinner.id, 1, "main");
    const state = { objects: [dinner, base], refs: [{ exported: branch, current: branch }, ...snapshot().refs] };
    expect(previewMirrorExport(files, state)).toMatchObject([
      { name: "bread", status: "unchanged" },
      { name: "main", status: "unchanged" },
    ]);
    const parent = files[1]!;
    expect(previewMirrorExport([parent], state)).toMatchObject([{ name: "main", status: "unchanged" }]);
    const invalid = { ...parent, contents: parent.contents.replace(base.id, missing) };
    expect(() => previewMirrorExport([invalid], state)).toThrow(/locked to unknown Version/);
    expect(() => previewMirrorExport([parent], { objects: [dinner], refs: [state.refs[0]!] })).toThrow(
      /locked to unknown Version/,
    );
  });
});
