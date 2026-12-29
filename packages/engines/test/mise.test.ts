import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Bundle,
  EquipmentSnapshot,
  EquipmentTypes,
  ONE,
  parseQuantity,
  parseStrictJson,
} from "@honestonions/recipe-schema";
import { loadLexicon } from "@honestonions/techniques";
import {
  type Expansion,
  type XEdge,
  type XNode,
  buildEquipmentRegistry,
  buildLibrary,
  compareCodeUnits,
  expand,
  resolveEquipment,
} from "../src/core/index.ts";
import { type MiseTimeline, miseEnPlace, renderMise } from "../src/render/index.ts";
import { clock, schedule, stationDataOf } from "../src/schedule/index.ts";

const root = join(import.meta.dirname, "../../..");
const dir = join(root, "fixtures/recipes");
const reference = join(root, "packages/reference-data");

const lib = buildLibrary(
  readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort(compareCodeUnits)
    .map((file) => Bundle.parse(parseStrictJson(readFileSync(join(dir, file), "utf8")))),
);

const equipment = EquipmentTypes.parse(parseStrictJson(readFileSync(join(reference, "equipment-types.json"), "utf8")));
const registry = buildEquipmentRegistry(equipment.equipment_types);
const kitchen = resolveEquipment(
  EquipmentSnapshot.parse(
    parseStrictJson(readFileSync(join(reference, "kitchens", "typical-us-apartment.json"), "utf8")),
  ),
  registry,
);
const stations = stationDataOf(parseStrictJson(readFileSync(join(reference, "stations.json"), "utf8")));

const menu = expand(lib, "menu-fall-dinner");

// Reuse schema-validated nodes from the fixture while controlling expanded
// edges, quantities and scheduled times independently of placement.
function example(kind: "input" | "op"): XNode {
  const found = menu.nodes.find(
    (node) => node.node.kind === kind && !(node.node.kind === "input" && node.node.utility),
  );
  if (!found) throw new Error(`menu-fall-dinner has no ${kind} node`);
  return found;
}

const ingredient = example("input");
const operation = example("op");

function input(path: string, quantity?: string): XNode {
  return {
    path,
    impl: ingredient.impl,
    node: ingredient.node,
    factor: ONE,
    state: {},
    inputs: [],
    after: [],
    ...(ingredient.product !== undefined ? { product: ingredient.product } : {}),
    ...(quantity !== undefined ? { qty: parseQuantity(quantity) } : {}),
  };
}

function op(path: string, inputs: XEdge[]): XNode {
  return {
    path,
    impl: operation.impl,
    node: operation.node,
    factor: ONE,
    state: operation.state,
    inputs,
    after: [],
  };
}

function expansion(nodes: readonly XNode[]): Expansion {
  return {
    root: menu.root,
    factor: ONE,
    nodes,
    selections: [],
    decisions: [],
    batches: [],
    dropped: [],
    issues: [],
    warnings: [],
    outputs: {},
  };
}

type FixtureTask = MiseTimeline["tasks"][number];

function plan(nodes: readonly XNode[], tasks: readonly FixtureTask[]) {
  return miseEnPlace(expansion(nodes), { tasks, issues: [] }, lib);
}

describe("mise en place (#37)", () => {
  it("shares a bowl for inputs entering the same operation together", () => {
    const result = plan(
      [input("flour", "80 g"), input("sugar", "20 g"), op("mix", [{ from: "flour" }, { from: "sugar" }])],
      [{ kind: "step", node: "mix", start: -120, end: -60 }],
    );

    expect(result.bowls).toHaveLength(1);
    expect(result.bowls[0]).toMatchObject({
      node: "mix",
      at: -120,
      free: -60,
      size: "small",
      vessel: 1,
      inputs: [
        { from: "flour", tare: true },
        { from: "sugar", tare: true },
      ],
    });
    expect(result.containers).toEqual({
      small: 1,
      medium: 0,
      large: 0,
      unknown: 0,
    });
  });

  it("groups simultaneous additions separately from the initial inputs", () => {
    const result = plan(
      [
        input("base", "50 g"),
        input("salt", "2 g"),
        input("spice", "3 g"),
        op("cook", [{ from: "base" }, { from: "salt" }, { from: "spice" }]),
      ],
      [
        {
          kind: "step",
          node: "cook",
          start: -600,
          end: -60,
          additions: [
            { from: "salt", at: -180 },
            { from: "spice", at: -180 },
          ],
        },
      ],
    );

    expect(
      result.bowls.map((bowl) => ({
        at: bowl.at,
        from: bowl.inputs.map((item) => item.from),
      })),
    ).toEqual([
      { at: -600, from: ["base"] },
      { at: -180, from: ["salt", "spice"] },
    ]);
    expect(result.containers.small).toBe(2);
    expect(result.issues).toEqual([]);
  });

  it("keeps additions at distinct seconds apart even when their clocks round alike", () => {
    const result = plan(
      [input("a", "10 g"), input("b", "10 g"), op("mix", [{ from: "a" }, { from: "b" }])],
      [
        {
          kind: "step",
          node: "mix",
          start: -300,
          end: -30,
          additions: [
            { from: "a", at: -121 },
            { from: "b", at: -120 },
          ],
        },
      ],
    );

    expect(result.bowls.map((bowl) => bowl.at)).toEqual([-121, -120]);
  });

  it("suggests a fresh tare for each gram draw before the other measures", () => {
    const result = plan(
      [
        input("milk", "1 [cup_us]"),
        input("flour", "200 g"),
        input("sugar", "25 g"),
        op("mix", [{ from: "milk" }, { from: "flour" }, { from: "sugar" }]),
      ],
      [{ kind: "step", node: "mix", start: -180, end: -120 }],
    );

    expect(result.bowls[0]?.inputs.map(({ from, tare }) => ({ from, tare }))).toEqual([
      { from: "flour", tare: true },
      { from: "sugar", tare: true },
      { from: "milk", tare: false },
    ]);

    const text = renderMise(result);
    expect(text.match(/tare → weigh/g)).toHaveLength(2);
    expect(text).toContain("200 g");
    expect(text).toContain("25 g");
    expect(result.bowls[0]?.size).toBe("unknown");
  });

  it("weighs the explicit draw and preserves a remainder without weighing it again", () => {
    const result = plan(
      [
        input("pool", "600 g"),
        op("first", [{ from: "pool", qty: parseQuantity("40 g") }]),
        op("second", [{ from: "pool", qty: "remainder" }]),
      ],
      [
        { kind: "step", node: "first", start: -120, end: -60 },
        { kind: "step", node: "second", start: -60, end: 0 },
      ],
    );

    expect(result.bowls[0]).toMatchObject({
      size: "small",
      inputs: [{ qty: parseQuantity("40 g"), tare: true }],
    });
    expect(result.bowls[1]).toMatchObject({
      size: "unknown",
      inputs: [{ qty: "remainder", tare: false }],
    });
    expect(result.bowls[1]?.inputs[0]?.label).toContain("the rest");
  });

  it("does not weigh a shared pool's entire amount for each implicit draw", () => {
    const pool: XNode = { ...input("pool", "600 g"), sharedPool: true };
    const result = plan(
      [pool, op("first", [{ from: "pool" }]), op("second", [{ from: "pool" }])],
      [
        { kind: "step", node: "first", start: -120, end: -60 },
        { kind: "step", node: "second", start: -60, end: 0 },
      ],
    );

    expect(result.bowls.map((bowl) => bowl.inputs[0]?.tare)).toEqual([false, false]);
    expect(result.bowls.map((bowl) => bowl.inputs[0]?.qty)).toEqual([undefined, undefined]);
    expect(result.bowls.every((bowl) => bowl.size === "unknown")).toBe(true);
  });

  it("keeps as-needed quantities as limits instead of fixed weighing instructions", () => {
    const result = plan(
      [input("salt", "10 g"), op("season", [{ from: "salt", asNeeded: true }])],
      [{ kind: "step", node: "season", start: -60, end: 0 }],
    );

    const draw = result.bowls[0]?.inputs[0];
    expect(draw?.tare).toBe(false);
    expect(draw?.label).toContain("up to");
    expect(draw?.label).toContain("as needed");
  });

  it("uses the amount supplied to an open input by its parent", () => {
    const bound: XNode = {
      ...input("child/open"),
      boundFrom: "parent",
      inputs: [{ from: "parent", qty: parseQuantity("75 g") }],
    };

    const result = plan(
      [input("parent", "300 g"), bound, op("child/mix", [{ from: "child/open" }])],
      [{ kind: "step", node: "child/mix", start: -120, end: 0 }],
    );

    expect(result.bowls[0]).toMatchObject({
      size: "small",
      inputs: [{ qty: parseQuantity("75 g"), tare: true }],
    });
    expect(result.bowls[0]?.inputs[0]?.label).toContain("75 g");
  });

  it("sizes a bowl using the combined exact amounts, including fractional boundaries", () => {
    const result = plan(
      [
        input("a", "199/2 g"),
        input("b", "1/2 g"),
        input("c", "1 g"),
        op("small", [{ from: "a" }, { from: "b" }]),
        op("medium", [{ from: "a" }, { from: "b" }, { from: "c" }]),
      ],
      [
        { kind: "step", node: "small", start: -120, end: -60 },
        { kind: "step", node: "medium", start: -60, end: 0 },
      ],
    );

    expect(result.bowls.map((bowl) => bowl.size)).toEqual(["small", "medium"]);
    expect(result.containers.small).toBe(1);
    expect(result.containers.medium).toBe(1);
  });

  it("counts volume loads separately and leaves unquantified loads unknown", () => {
    const result = plan(
      [
        input("little", "1/2 [cup_us]"),
        input("some", "2 [cup_us]"),
        input("much", "3 [cup_us]"),
        input("unknown"),
        op("a", [{ from: "little" }]),
        op("b", [{ from: "some" }]),
        op("c", [{ from: "much" }]),
        op("d", [{ from: "unknown" }]),
      ],
      [
        { kind: "step", node: "a", start: -240, end: -180 },
        { kind: "step", node: "b", start: -180, end: -120 },
        { kind: "step", node: "c", start: -120, end: -60 },
        { kind: "step", node: "d", start: -60, end: 0 },
      ],
    );

    expect(result.bowls.map((bowl) => bowl.size)).toEqual(["small", "medium", "large", "unknown"]);
    expect(result.containers).toEqual({
      small: 1,
      medium: 1,
      large: 1,
      unknown: 1,
    });
  });

  it("reuses the lowest free vessel at the exact release boundary", () => {
    const result = plan(
      [
        input("a", "20 g"),
        input("b", "30 g"),
        input("c", "40 g"),
        op("first", [{ from: "a" }]),
        op("second", [{ from: "b" }]),
        op("third", [{ from: "c" }]),
      ],
      [
        { kind: "step", node: "third", start: -120, end: 0 },
        { kind: "step", node: "second", start: -240, end: -60 },
        { kind: "step", node: "first", start: -300, end: -120 },
      ],
    );

    expect(result.bowls.map(({ node, vessel }) => ({ node, vessel }))).toEqual([
      { node: "first", vessel: 1 },
      { node: "second", vessel: 2 },
      { node: "third", vessel: 1 },
    ]);
    expect(result.containers.small).toBe(2);
  });

  it("keeps simultaneous operations separate and orders equal times by node path", () => {
    const nodes = [input("a", "20 g"), input("b", "40 g"), op("z-mix", [{ from: "a" }]), op("a-mix", [{ from: "b" }])];
    const tasks: FixtureTask[] = [
      { kind: "step", node: "z-mix", start: -120, end: -60 },
      { kind: "step", node: "a-mix", start: -120, end: -60 },
    ];

    const result = plan(nodes, tasks);
    expect(result).toEqual(plan(nodes, [...tasks].reverse()));
    expect(result.bowls.map((bowl) => bowl.node)).toEqual(["a-mix", "z-mix"]);
    expect(result.bowls.map((bowl) => bowl.vessel)).toEqual([1, 2]);
    expect(result.containers.small).toBe(2);
  });

  it("ignores inferred tasks and operations without food inputs", () => {
    const result = plan(
      [input("a", "20 g"), op("clean", [{ from: "a" }]), op("empty", [])],
      [
        { kind: "clean", node: "clean", start: -120, end: -60 },
        { kind: "step", node: "empty", start: -60, end: 0 },
      ],
    );

    expect(result.bowls).toEqual([]);
    expect(result.containers).toEqual({
      small: 0,
      medium: 0,
      large: 0,
      unknown: 0,
    });
    expect(renderMise(result)).toContain("prep bowls: none");
  });

  it("retains unique expansion and scheduling issues", () => {
    const exp = { ...expansion([]), issues: ["expansion problem"] };
    const result = miseEnPlace(exp, { tasks: [], issues: ["expansion problem", "schedule problem"] }, lib);

    expect(result.issues).toEqual(["expansion problem", "schedule problem"]);
    expect(renderMise(result)).toContain("schedule problem");
  });

  it("renders menu-fall-dinner with the current kitchen and schedule", () => {
    const timeline = schedule(menu, lib, {
      mode: "jit",
      equipment: { kitchen, registry },
      lexicon: loadLexicon(),
      stations,
    });

    const result = miseEnPlace(menu, timeline, lib);
    const text = renderMise(result, (seconds) => clock(seconds, 18 * 60));

    expect(result.bowls.length).toBeGreaterThan(0);
    expect(result.bowls.some((bowl) => bowl.inputs.length > 1)).toBe(true);
    expect(result.bowls.every((bowl) => bowl.inputs.length > 0)).toBe(true);

    for (const bowl of result.bowls) {
      expect(bowl.vessel).toBeGreaterThan(0);
      expect(bowl.vessel).toBeLessThanOrEqual(result.containers[bowl.size]);
      expect(bowl.free).toBeGreaterThanOrEqual(bowl.at);
    }

    expect(text).toMatchSnapshot();
  });
});
