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
import { type MirrorSnapshot, previewMirror } from "../src/mirror-preview.ts";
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

  it("never publishes synthetic Versions, mutates snapshots, writes objects or refs, or requests a remote", () => {
    const remote = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Unexpected network request");
    });
    const state = snapshot(local);
    const before = canonicalJson(state);
    const result = previewMirror([file()], state);
    expect(previewMirror([file()], state)).toEqual(result);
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
