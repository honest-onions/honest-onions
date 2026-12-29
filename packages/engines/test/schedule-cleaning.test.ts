import { equipmentId, productId, techniqueId } from "./references.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Bundle,
  Implementation,
  EquipmentSnapshot,
  EquipmentTypes,
  parseStrictJson,
} from "@honestonions/recipe-schema";
import { buildEquipmentRegistry, buildLibrary, expand, resolveEquipment } from "../src/core/index.ts";
import { schedule, validateTimeline, replan, startPrerequisites } from "../src/schedule/index.ts";

const read = (path: string) => parseStrictJson(readFileSync(path, "utf8"));
const fixtures = join(import.meta.dirname, "../../../fixtures/recipes");
const bundles = readdirSync(fixtures)
  .filter((f) => f.endsWith(".json"))
  .map((f) => Bundle.parse(read(join(fixtures, f))));
const lib = buildLibrary(bundles);
const ref = join(import.meta.dirname, "../../reference-data");
const registry = buildEquipmentRegistry(EquipmentTypes.parse(read(join(ref, "equipment-types.json"))).equipment_types);
const kitchen = resolveEquipment(
  EquipmentSnapshot.parse(read(join(ref, "kitchens/typical-us-apartment.json"))),
  registry,
);
const equipment = { kitchen, registry };

const cleans = (tl: ReturnType<typeof schedule>) => tl.tasks.filter((t) => t.kind === "clean");
const wrongCleanings = [
  { kind: "preheat", target: equipmentId("whisk") },
  { kind: "clean", target: equipmentId("bowl") },
] as const;

describe("inferred cleaning steps (#348)", () => {
  it("washes the whisk between the buttermilk's whisking and the dry mix's (pancakes, one whisk)", () => {
    const exp = expand(lib, "pancakes-dairy-free");
    const tl = schedule(exp, lib, { equipment });
    const wash = cleans(tl);
    expect(wash.map((t) => t.node)).toEqual([`clean@${equipmentId("whisk")}`]);
    const [w] = wash;
    expect(w).toMatchObject({
      kind: "clean",
      target: equipmentId("whisk"),
      load: 100,
      resources: ["cook", equipmentId("whisk")],
    });
    // The type's `clean` time, "~30 s".
    expect(w!.end - w!.start).toBe(30);
    // It sits between the two uses: the step before it ends by its start, and a step after it starts at or after its end.
    const whisks = tl.tasks.filter((t) => t.resources.includes(equipmentId("whisk")) && t !== w);
    expect(whisks.some((t) => t.end <= w!.start)).toBe(true);
    expect(whisks.some((t) => t.start >= w!.end)).toBe(true);
    expect(tl.issues.filter((i) => /over-books|starts before/.test(i))).toEqual([]);
    expect(validateTimeline(exp, lib, tl, { equipment })).toEqual(
      tl.issues.filter((i) => !i.startsWith("doesn't fit")),
    );
  });

  it("does not store an output that only the whisk cleaning waits for (#141)", () => {
    const step = (text: string, attention: string, duration: string) => ({
      technique: techniqueId("mix"),
      text,
      time: { attention, duration },
    });
    const op = (id: string, attention: string, duration: string, extra: object = {}) => ({
      id,
      kind: "op",
      ...step(id, attention, duration),
      ...extra,
    });
    const impl = Implementation.parse({
      id: "whisking",
      params: {},
      produces: [{ port: "out", product: productId("water") }],
      equipment: { before: { type: equipmentId("whisk") }, after: { type: equipmentId("whisk") } },
      nodes: [
        op("make", "active", "10 min", {
          uses: ["before"],
          storage: [
            {
              condition: "fridge",
              max: "3 d",
              enter: step("chill", "active", "1 h"),
              exit: step("warm", "active", "30 min"),
            },
          ],
        }),
        op("rest", "passive", "3 h", { in: ["make"] }),
        op("finish", "active", "10 min", { uses: ["after"], in: ["rest"] }),
      ],
      outputs: { out: { from: "finish" } },
    });
    const lib = buildLibrary([{ format: "recipe-graph/1.0", implementations: [impl] }]);
    const exp = expand(lib, impl.id);
    const opts = {
      equipment,
      available: [
        [-12000, -11400],
        [-630, 0],
      ] as const,
    };
    const tl = schedule(exp, lib, opts);
    expect(cleans(tl)[0]?.start).toBe(-630);
    expect(tl.tasks.find((t) => t.node === "make")?.stored).toBeUndefined();
    expect(tl.issues).toEqual([]);
    expect(validateTimeline(exp, lib, tl, opts)).toEqual([]);
    expect(replan(exp, lib, tl, { now: -13000, done: [], running: [] }, opts).tasks).toEqual(tl.tasks);
  });

  it("reports a missing whisk cleaning when a timeline is edited by hand", () => {
    const exp = expand(lib, "pancakes-dairy-free");
    const tl = schedule(exp, lib, { equipment });
    const node = `clean@${equipmentId("whisk")}`;
    const edited = { ...tl, tasks: tl.tasks.filter((t) => t.node !== node) };
    const missing = `${node}: missing cleaning step`;
    expect(validateTimeline(exp, lib, edited, { equipment })).toEqual([missing]);

    const late = edited.tasks.map((t) => (t.node === "cook" ? { ...t, end: 60 } : t));
    expect(validateTimeline(exp, lib, { ...edited, tasks: late }, { equipment })).toEqual([
      missing,
      "cook: ends after serving",
    ]);
  });

  it.each(wrongCleanings)("keeps the whisk cleaning separate from $kind on $target at its ID", (action) => {
    const exp = expand(lib, "pancakes-dairy-free");
    const tl = schedule(exp, lib, { equipment });
    const node = `clean@${equipmentId("whisk")}`;
    const tasks = tl.tasks.map((t) => (t.node === node ? { ...t, ...action } : t));
    const edited = { ...tl, tasks };
    const missing = `${node}#2: missing task`;
    expect(validateTimeline(exp, lib, edited, { equipment })).toEqual([missing]);
    const required = startPrerequisites(exp, lib, edited, { equipment });
    expect(required.get("wet")).toContain(`${node}#2`);
    expect(required.get(node)).toEqual([]);
    const next = replan(exp, lib, edited, { now: 0, done: [], running: [] }, { equipment });
    expect(next.issues).toContain(missing);
    expect(next.tasks).toEqual(tasks);
  });

  it("checks a cleaning introduced by making a whole sub-recipe ahead", () => {
    const whisk = { type: equipmentId("whisk") };
    const mix = (id: string, duration: string, extra: object = {}) => ({
      id,
      kind: "op",
      technique: techniqueId("mix"),
      text: id,
      time: { attention: "active", duration },
      ...extra,
    });
    const impl = Implementation.parse({
      id: "whisking",
      produces: ["a", "b"].map((port) => ({ port, product: productId("water") })),
      params: {},
      equipment: { a: whisk, b: whisk },
      nodes: [
        mix("base", "60 s"),
        mix("a", "60 s", { in: ["base"], uses: ["a"], storage: [{ condition: "fridge", max: "24 h" }] }),
        mix("b", "90 s", { in: ["base"], uses: ["b"], storage: [{ max: "24 h" }] }),
      ],
      outputs: { a: { from: "a" }, b: { from: "b" } },
    });
    const library = buildLibrary([{ format: "recipe-graph/1.0", implementations: [impl] }]);
    const exp = expand(library, impl.id);
    // Only a fits in the last window. Making it early with base orders the two whisk uses.
    const opts = {
      equipment,
      available: [
        [-5 * 3600, -4 * 3600],
        [-60, 0],
      ] as const,
    };
    const tl = schedule(exp, library, opts);
    const node = "clean@" + equipmentId("whisk");
    expect(cleans(tl).map((t) => t.node)).toEqual([node]);
    expect(validateTimeline(exp, library, tl, opts)).toEqual([]);
    const edited = { ...tl, tasks: tl.tasks.filter((t) => t.node !== node) };
    expect(validateTimeline(exp, library, edited, opts)).toEqual([node + ": missing cleaning step"]);
    for (const action of wrongCleanings) {
      const tasks = tl.tasks.map((t) => (t.node === node ? { ...t, ...action } : t));
      expect.soft(validateTimeline(exp, library, { ...tl, tasks }, opts)).toEqual([node + ": missing cleaning step"]);
    }
  });

  it("adds none without a kitchen: nothing says how many items there are", () => {
    expect(cleans(schedule(expand(lib, "pancakes-dairy-free"), lib))).toEqual([]);
  });

  it("never lets the cook wash while doing other hands-on work, in any fixture", () => {
    for (const impl of lib.implementations.values()) {
      if (impl.maturity === "L0") continue;
      const tl = schedule(expand(lib, impl.id), lib, { equipment });
      const busy = tl.tasks.filter((t) => t.load === 100 && t.end > t.start);
      for (const a of cleans(tl))
        for (const b of busy)
          if (a !== b) expect(a.end <= b.start || b.end <= a.start, `${impl.id}: ${a.node} / ${b.node}`).toBe(true);
    }
  });
});
