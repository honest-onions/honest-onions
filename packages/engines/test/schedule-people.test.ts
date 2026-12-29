import { equipmentId, productId, techniqueId } from "./references.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Bundle,
  EquipmentSnapshot,
  EquipmentTypes,
  Implementation,
  parseStrictJson,
} from "@honestonions/recipe-schema";
import { buildEquipmentRegistry, buildLibrary, expand, resolveEquipment } from "../src/core/index.ts";
import {
  type People,
  type ScheduleOptions,
  type Timeline,
  type Window,
  replan,
  schedule,
  validateTimeline,
} from "../src/schedule/index.ts";

const read = (path: string) => parseStrictJson(readFileSync(path, "utf8"));
const fixtures = join(import.meta.dirname, "../../../fixtures/recipes");
const bundles = readdirSync(fixtures)
  .filter((f) => f.endsWith(".json"))
  .map((f) => Bundle.parse(read(join(fixtures, f))));

const ref = join(import.meta.dirname, "../../reference-data");
const registry = buildEquipmentRegistry(EquipmentTypes.parse(read(join(ref, "equipment-types.json"))).equipment_types);

const present: readonly Window[] = [[-600, 0]];

function people(second = "Ben", ada: readonly Window[] = present, ben: readonly Window[] = present): People {
  return {
    assigned: new Map([
      ["a", "Ada"],
      ["b", second],
      ["serve", "Ada"],
    ]),
    available: new Map([
      ["Ada", ada],
      ["Ben", ben],
    ]),
  };
}

type Attention = "active" | "passive" | "intermittent";

function example(attention: Attention = "active", burners = 0) {
  const step = (id: string, kind: Attention) => ({
    id,
    kind: "op",
    technique: techniqueId(kind === "intermittent" ? "simmer" : "mix"),
    text: id,
    ...(burners > 0 ? { uses: ["heat"] } : {}),
    time: { attention: kind, duration: "2 min" },
  });

  const impl = Implementation.parse({
    id: "people-example",
    produces: [{ port: "out", product: productId("water") }],
    params: {},
    ...(burners > 0 ? { equipment: { heat: { type: equipmentId("burner") } } } : {}),
    nodes: [
      step("a", attention),
      step("b", "active"),
      {
        id: "serve",
        kind: "op",
        technique: techniqueId("serve"),
        text: "Serve",
        in: ["a", "b"],
        time: { attention: "active", duration: "1 min" },
      },
    ],
    outputs: { out: { from: "serve" } },
  });

  const lib = buildLibrary([...bundles, { format: "recipe-graph/1.0", implementations: [impl] }]);
  const exp = expand(lib, impl.id);
  const opts: ScheduleOptions = {
    lexicon: {
      contentId: "people-example",
      techniques: new Map([[techniqueId("simmer"), { polling: { every: "1 min", cost: "15 s" } }]]),
    },
    ...(burners > 0
      ? {
          equipment: {
            registry,
            kitchen: resolveEquipment(
              EquipmentSnapshot.parse({
                format: "recipe-graph/1.0",
                id: "people-kitchen",
                name: "People kitchen",
                items: [{ type: equipmentId("burner"), count: burners }],
              }),
              registry,
            ),
          },
        }
      : {}),
  };

  // Obtain canonical loads, equipment bindings and poll times before editing placement.
  const original = schedule(exp, lib, opts);
  const first = original.tasks.find((t) => t.node === "a");
  if (first === undefined) throw new Error("Missing task a");

  const simultaneous: Timeline = {
    ...original,
    tasks: original.tasks.map((t) => (t.node === "b" ? { ...t, start: first.start, end: first.end } : t)),
  };

  const check = (assignments: People, timeline: Timeline = simultaneous) =>
    validateTimeline(exp, lib, timeline, { ...opts, people: assignments });

  const canonical = (timeline: Timeline, available: readonly Window[] = present) =>
    validateTimeline(exp, lib, timeline, { ...opts, available });

  return { original, simultaneous, first, check, canonical, exp, lib, opts };
}

describe("explicit person assignments", () => {
  it("allows simultaneous hands-on work by two available people", () => {
    const { check, first } = example();
    expect(first.load).toBe(100);
    expect(check(people())).toEqual([]);
  });

  it("checks recorded simultaneous progress against the supplied owners while replanning pending work", () => {
    const { exp, lib, original, opts } = example();
    const progress = {
      now: -180,
      running: [],
      done: ["a", "b"].map((node) => ({ node, start: -300, end: -180 })),
    };
    const next = replan(exp, lib, original, progress, { ...opts, people: people() });
    expect(next.issues).toEqual([]);
    expect(next.tasks).toMatchObject([...progress.done, { node: "serve", start: -60, end: 0 }]);
    expect(replan(exp, lib, original, progress, { ...opts, people: people("Ada") }).issues).toEqual([
      "b: over-books Ada",
    ]);
    expect(replan(exp, lib, original, progress, opts).issues).toEqual(["b: over-books the cook or equipment"]);
  });

  it("names the person whose hands are double-booked", () => {
    const { check } = example();
    expect(check(people("Ada"))).toEqual(["b: over-books Ada"]);
  });

  it("allows one person to work during a passive step", () => {
    const { check, first } = example("passive");
    expect(first.load).toBe(0);
    expect(check(people("Ada"))).toEqual([]);
  });

  it("allows a safe passive step across a gap when its owner is present at both ends", () => {
    const { check, first } = example("passive");
    const available: readonly Window[] = [
      [-600, first.start + 10],
      [first.end - 10, 0],
    ];
    expect(check(people("Ben", available))).toEqual([]);
  });

  it("charges intermittent attention to the assigned person", () => {
    const { check, first } = example("intermittent");
    expect(first.load).toBe(25);
    expect(first.polls).toHaveLength(2);
    expect(check(people())).toEqual([]);
    expect(check(people("Ada"))).toEqual(["b: over-books Ada"]);
  });

  it("reports when the person responsible for polling becomes unavailable", () => {
    const { check, first } = example("intermittent");
    const available: readonly Window[] = [
      [-600, first.start + 10],
      [first.end - 10, 0],
    ];
    expect(check(people("Ben", available))).toEqual([
      "Ada: a: needs the cook, but runs outside the availability windows",
    ]);
  });

  it("checks each person's availability independently", () => {
    const { check, first } = example();
    expect(check(people("Ben", present, [[-600, first.end - 1]]))).toEqual([
      "Ben: b: needs the cook, but runs outside the availability windows",
    ]);
  });

  it("keeps a single burner shared between people", () => {
    const { check, first } = example("active", 1);
    expect(first.resources).toContain(equipmentId("burner"));
    expect(check(people())).toEqual([`b: over-books the ${equipmentId("burner")}`]);
  });

  it("allows simultaneous use when two burners are available", () => {
    const { check, first } = example("active", 2);
    expect(first.resources).toContain(equipmentId("burner"));
    expect(check(people())).toEqual([]);
  });

  it("keeps equipment occupied during passive work", () => {
    const { check } = example("passive", 1);
    expect(check(people())).toEqual([`b: over-books the ${equipmentId("burner")}`]);
  });

  it("preserves dependencies across people", () => {
    const { check, simultaneous, first } = example();
    const early: Timeline = {
      ...simultaneous,
      tasks: simultaneous.tasks.map((t) =>
        t.node === "serve" ? { ...t, start: first.start - 60, end: first.start } : t,
      ),
    };
    expect(check(people(), early)).toEqual(["serve starts before a ends", "serve starts before b ends"]);
  });

  it("rejects missing assignments and unknown people", () => {
    const { check } = example();
    const assigned = new Map(people().assigned);
    assigned.delete("b");
    expect(check({ ...people(), assigned })).toEqual(["b: no person assigned"]);
    expect(check(people("Casey"))).toEqual(["b: unknown person Casey"]);
  });

  it("matches canonical one-person validation for a feasible timeline", () => {
    const { original, check, canonical } = example();
    expect(canonical(original)).toEqual([]);
    expect(check(people("Ada"), original)).toEqual(canonical(original));
  });

  it("matches canonical one-person rejection and identifies the overloaded person", () => {
    const { simultaneous, check, canonical } = example();
    expect(canonical(simultaneous)).toEqual(["b: over-books the cook or equipment"]);
    expect(check(people("Ada"))).toEqual(["b: over-books Ada"]);
  });

  it("returns identical one-person dependency violations", () => {
    const { original, check, canonical } = example();
    const early: Timeline = {
      ...original,
      tasks: original.tasks.map((t) => (t.node === "serve" ? { ...t, start: -420, end: -360 } : t)),
    };
    expect(canonical(early)).toEqual(["serve starts before a ends", "serve starts before b ends"]);
    expect(check(people("Ada"), early)).toEqual(canonical(early));
  });

  it("matches canonical one-person availability rejection", () => {
    const { original, check, canonical } = example();
    const available: readonly Window[] = [[-60, 0]];
    const expected = canonical(original, available);
    expect(expected).toHaveLength(2);
    expect(check(people("Ada", available), original)).toEqual(expected.map((issue) => `Ada: ${issue}`));
  });
});
