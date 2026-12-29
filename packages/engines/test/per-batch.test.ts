import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Bundle,
  FORMAT,
  Implementation,
  implementationId,
  type OpNode,
  parseQuantity,
  parseStrictJson,
  rat,
} from "@honestonions/recipe-schema";
import {
  allergens,
  buildLibrary,
  expand,
  graphIssues,
  inlineSubRecipe,
  planCapacityBatches,
} from "../src/core/index.ts";
import {
  type FocusTask,
  displayEdgeAmount,
  focusSteps,
  renderExpansion,
  renderImplementation,
  renderPrint,
  renderShopping,
} from "../src/render/index.ts";
import { nutrition, recipeIngredients, shoppingList, shoppingListForCooks } from "../src/scale/index.ts";
import { replan, schedule, startPrerequisites, validateTimeline } from "../src/schedule/index.ts";
import { equipmentId, productId, techniqueId } from "./references.ts";

const dir = join(import.meta.dirname, "../../../fixtures/recipes");
const fixtures = buildLibrary(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => Bundle.parse(parseStrictJson(readFileSync(join(dir, f), "utf8")))),
);

it("keeps the guava requirement per siphon without inventing a total from the carbonated yield", () => {
  const product = productId("co2-cartridge");
  const exp = expand(fixtures, "guava-alinea");
  const stock = [{ product, qty: parseQuantity("5") }];
  const shopping = shoppingListForCooks([{ cook: "dinner", exp }], fixtures, stock);
  const line = shopping.list.lines.find((l) => l.product === product);
  expect(line).toMatchObject({ totals: [], parts: [] });
  expect(line?.unquantified).toMatchObject([{ path: "soda/co2", text: expect.stringContaining("1 per siphon batch") }]);
  expect(line?.unquantified[0]?.text).toMatch(/total unknown.*usable fill.*conversion.*measured state/);
  expect(shopping.remaining).toEqual(stock);
  expect(shopping.issues).toEqual([expect.stringMatching(/^dinner: soda\/charge: .*usable fill.*conversion/)]);
  expect(shoppingList(exp).lines.find((l) => l.product === product)).toEqual(line);
  expect(recipeIngredients(exp, fixtures).find((l) => l.product === product)).toEqual(line);
  expect(renderShopping(shopping.list, fixtures)).toContain("CO2 cartridge: 1 per siphon batch");
  const soda = fixtures.implementations.get("guava-soda-alinea")!;
  expect(renderImplementation(soda, fixtures)).toContain("1 CO2 cartridge per siphon batch");
  expect(renderExpansion(exp, fixtures)).toContain("1 CO2 cartridge per siphon batch");
  const source = exp.nodes.find((n) => n.path === "soda/co2")!;
  expect(source.node).toMatchObject({ note: "per siphon", qty: "1" });
  expect(source.qty).toBeUndefined();
  expect(displayEdgeAmount(fixtures, { from: source.path }, source)).toBe("1 per siphon batch");

  const req = {
    product: productId("guava-soda"),
    measured: "before" as const,
    nominalCapacity: parseQuantity("1 L"),
    items: ["vessel"],
    perBatch: [],
    demand: parseQuantity("2855 g"),
    outputConversions: soda.outputs.out!.conversions!,
  };
  const unresolved = shoppingListForCooks(
    [{ cook: "dinner", exp, capacity: new Map([["soda/charge", req]]) }],
    fixtures,
    stock,
  );
  expect(unresolved.issues).toEqual([
    "dinner: soda/charge: need a known positive usable fill limit",
    expect.stringMatching(/dinner: soda\/charge: demand 2855 g not comparable with 1 L/),
  ]);
  expect(unresolved.list.lines.find((l) => l.product === product)?.totals).toEqual([]);
  expect(unresolved.remaining).toEqual(stock);
});

const liquid = productId("stock");
const liner = productId("liner");
const tape = productId("tape");
const pack = {
  id: "pack",
  kind: "op",
  technique: techniqueId("pack"),
  optional: true,
  in: ["stock", "liner"],
  uses: ["box"],
  text: "Pack {stock} using {liner}.",
};
const input = { id: "liner", kind: "input", product: liner, qty: "1 {liner}", scaling: "fixed", per_batch: "box" };

function portion(extra = {}, op = {}, more: unknown[] = []) {
  return Implementation.parse({
    id: "portion",
    produces: [{ port: "out", product: liquid }],
    params: { volume: { kind: "scale", default: "1 L" } },
    equipment: { box: { type: equipmentId("container") } },
    nodes: [
      { id: "stock", kind: "input", product: liquid, qty: "1 L" },
      { ...input, ...extra },
      { ...pack, ...op },
      ...more,
    ],
    outputs: { out: { from: "pack" } },
  });
}

function packing(volume: string, includeOptional = true, extra = {}, linerProduct = {}) {
  const recipe = portion(extra);
  expect(graphIssues(recipe)).toEqual([]);
  const lib = buildLibrary([
    Bundle.parse({
      format: FORMAT,
      implementations: [recipe],
      products: [
        { id: liquid, name: "Stock", slug: "stock" },
        { id: liner, name: "Liner", slug: "liner", ...linerProduct },
      ],
    }),
  ]);
  const exp = expand(lib, recipe.id, { params: { volume }, includeOptional });
  expect(exp.issues).toEqual([]);
  const demand = exp.nodes.find((n) => n.path === "stock")!.qty!;
  const req = {
    product: liquid,
    measured: "after" as const,
    demand,
    items: ["box-1"],
    usableCapacity: parseQuantity("1 L"),
    perBatch: [{ product: tape, qty: parseQuantity("1/4 cm") }],
  };
  return { lib, exp, req, capacity: new Map([["pack", req]]) };
}

describe("recipe consumables per batch", () => {
  it.each([
    ["2 L", 2],
    ["21/10 L", 3],
    ["2001 mL", 3],
  ] as const)("uses the exact demand for %s once", (volume, count) => {
    const { exp, lib, capacity } = packing(volume);
    const plan = planCapacityBatches(exp, lib, capacity);
    expect(plan.issues).toEqual([]);
    expect(plan.plans[0]).toMatchObject({ batches: rat(count), rounds: rat(count) });
    const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib);
    expect(result.issues).toBeUndefined();
    expect(result.balances.find((b) => b.product === liner)?.contributions).toEqual([
      { cook: "lunch", path: "liner", qty: parseQuantity(String(count) + " {liner}") },
    ]);
    expect(result.list.lines.find((l) => l.product === liner)).toMatchObject({
      totals: [String(count) + " liners"],
      unquantified: [],
    });
    expect(result.balances.find((b) => b.product === tape)?.contributions).toEqual([
      { cook: "lunch", path: "pack", qty: parseQuantity(count === 2 ? "1/2 cm" : "3/4 cm") },
    ]);
  });

  it("respects an explicit amount per operation before pantry deductions, even for concurrent items", () => {
    const { exp, lib, req } = packing("21/10 L", true, { qty: "2 {liner}" });
    const capacity = new Map([["pack", { ...req, items: ["a", "b", "a"], perBatch: [] }]]);
    expect(planCapacityBatches(exp, lib, capacity).plans[0]).toMatchObject({
      batches: rat(3),
      rounds: rat(2),
      consumables: [{ product: liner, qty: parseQuantity("6 {liner}") }],
    });
    const pantry = [{ product: liner, qty: parseQuantity("4 {liner}") }];
    const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib, pantry);
    expect(result.list.lines.find((l) => l.product === liner)?.totals).toEqual(["2 liners"]);
    expect(result.remaining).toEqual([]);
  });

  it("counts no consumables for a skipped operation or zero demand", () => {
    const pantry = [{ product: liner, qty: parseQuantity("1 {liner}") }];
    const active = packing("2 L");
    const zero = { ...active, capacity: new Map([["pack", { ...active.req, demand: parseQuantity("0 L") }]]) };
    for (const { exp, lib, capacity } of [packing("2 L", false), zero]) {
      const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib, pantry);
      expect(result.issues).toBeUndefined();
      expect(result.list.lines.map((l) => l.product)).toEqual([liquid]);
      expect(result.remaining).toEqual(pantry);
    }
  });

  it("keeps a lower bound explicit when the number of batches is known", () => {
    const { exp, lib, capacity } = packing("2 L", true, { qty: ">=1 {liner}" });
    const pantry = [{ product: liner, qty: parseQuantity("1 {liner}") }];
    const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib, pantry);
    expect(result.list.lines.find((l) => l.product === liner)).toMatchObject({
      totals: [],
      unquantified: [{ path: "liner", text: "at least 2 liners" }],
    });
    expect(result.remaining).toEqual(pantry);
  });

  it("reports every missing Cook binding for an active declaration", () => {
    const { exp, lib } = packing("2 L");
    const capacity = new Map([["pack", { product: liquid, measured: "after" as const, items: [], perBatch: [] }]]);
    const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib);
    expect(result.issues).toEqual([
      "lunch: pack: need a single scaled demand for batch planning",
      "lunch: pack: no equipment assigned for batching",
      "lunch: pack: need a known positive usable fill limit",
    ]);
    expect(result.list.lines.find((l) => l.product === liner)).toMatchObject({
      totals: [],
      unquantified: [{ path: "liner", text: expect.stringContaining("1 liner per box batch") }],
    });
  });

  it("rounds whole Product counts for each batch and retains the exact rate", () => {
    const { exp, lib, capacity } = packing("2 L", true, { qty: "3/2 {liner}" }, { round_to: "1 {liner}" });
    const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib);
    expect(result.list.lines.find((l) => l.product === liner)?.totals).toEqual(["4 liners"]);
    const source = exp.nodes.find((n) => n.path === "liner")!;
    expect(source.qty).toBeUndefined();
    expect(source.perBatch).toEqual({
      slot: "box",
      qty: parseQuantity("2 {liner}"),
      exact: parseQuantity("3/2 {liner}"),
    });
    expect(displayEdgeAmount(lib, { from: source.path }, source)).toBe("2 liners per box batch");
    expect(renderExpansion(exp, lib)).toContain("liner: 1½ liners per box batch, use 2 liners (½ liner more)");
  });

  it("shows every one-sided total or unresolved rate even when two Cooks need the same amount", () => {
    const { exp, lib, capacity } = packing("2 L", true, { qty: ">=1 {liner}" });
    const cooks = ["lunch", "dinner"].map((cook) => ({ cook, exp, capacity }));
    const resolved = shoppingListForCooks(cooks, lib);
    expect(renderShopping(resolved.list, lib)).toContain("at least 2 liners + at least 2 liners");
    const missing = shoppingListForCooks(
      cooks.map(({ cook, exp }) => ({ cook, exp })),
      lib,
    );
    expect(renderShopping(missing.list, lib).match(/at least 1 liner per box batch/g)).toHaveLength(2);
  });

  it("preserves repeated rates while still deduplicating ordinary notes in print and shopping", () => {
    const recipe = portion({}, { in: ["stock", "liner", "lining", "a", "b"] }, [
      { ...input, id: "lining" },
      { id: "a", kind: "input", product: tape },
      { id: "b", kind: "input", product: tape },
    ]);
    const lib = buildLibrary([{ format: FORMAT, implementations: [recipe] }]);
    const exp = expand(lib, recipe.id, { includeOptional: true });
    for (const text of [renderPrint(exp, lib).split("\nMethod")[0]!, renderShopping(shoppingList(exp, lib), lib)]) {
      expect(text.match(/1 liner per box batch \(total unknown/g)).toHaveLength(2);
      expect(text.match(/to taste/g)).toHaveLength(1);
    }
  });

  it("needs no fill limit for zero demand even when the operation draws from different batch slots", () => {
    const recipe = portion({}, { uses: ["box", "tray"], in: ["stock", "liner", "sheet"] }, [
      { ...input, id: "sheet", product: tape, per_batch: "tray", qty: "1 cm" },
    ]);
    recipe.equipment!.tray = { type: equipmentId("tray") };
    expect(graphIssues(recipe)).toEqual([]);
    const lib = buildLibrary([{ format: FORMAT, implementations: [recipe] }]);
    const exp = expand(lib, recipe.id, { includeOptional: true });
    const { req } = packing("2 L");
    const plan = (amount: string) =>
      planCapacityBatches(exp, lib, new Map([["pack", { ...req, demand: parseQuantity(amount), perBatch: [] }]]));
    expect(plan("2 L")).toMatchObject({
      issues: ["pack: cannot use one fill limit for different batch slots"],
      unresolved: [{ product: liner }, { product: tape }],
    });
    expect(plan("0 L")).toEqual({ plans: [], issues: [] });
  });

  function progressive(
    guard?: string | string[],
    extra = {},
    options: {
      other?: "first" | "last";
      half?: boolean;
      includeOptional?: boolean;
      levels?: string[];
      configure?: (child: Implementation, step: OpNode) => void;
    } = {},
  ) {
    const child = portion(extra, {
      optional: false,
      ...(guard ? { when: { thickness: guard } } : {}),
      text: "Pack {stock} with {liner} until {thickness}.",
    });
    child.produces[0]!.state = { thickness: "$thickness" };
    child.params.thickness = { kind: "state", of: `${liquid}.thickness`, default: "thick" };
    if (options.half) child.params.volume = { kind: "scale", default: "1 L", step: "1 L" };
    const other = productId("sauce");
    if (options.other) {
      const another = { kind: "state" as const, of: `${other}.thickness`, default: "thin" };
      child.params = options.other === "first" ? { another, ...child.params } : { ...child.params, another };
    }
    options.configure?.(
      child,
      child.nodes.find((n) => n.kind === "op")!,
    );
    const levels = options.levels ?? ["thin", "thick"];
    const ids = options.levels ? levels.map((_, i) => `share${i}`) : levels;
    const parent = Implementation.parse({
      id: "pair",
      produces: [{ port: "out", product: liquid }],
      params: {},
      nodes: [
        ...levels.map((thickness, index) => ({
          id: ids[index],
          kind: "use",
          product: liquid,
          state: { thickness },
          qty: options.half ? "1/2 L" : "1 L",
          measured: "after",
          select: { implementation: child.id },
        })),
        { id: "serve", kind: "op", technique: techniqueId("combine"), in: ids, text: "Serve." },
      ],
      outputs: { out: { from: "serve" } },
    });
    const lib = buildLibrary([
      Bundle.parse({
        format: FORMAT,
        implementations: [child, parent],
        products: [
          {
            id: liquid,
            name: "stock",
            slug: "stock",
            state: { thickness: { values: levels, progressive: true } },
          },
          { id: liner, name: "liner", slug: "liner" },
          { id: productId("water"), name: "water", slug: "water" },
          { id: other, name: "sauce", slug: "sauce", state: { thickness: { values: ["thin", "thick"] } } },
        ],
      }),
    ]);
    const exp = expand(lib, parent.id, { includeOptional: options.includeOptional ?? false });
    expect(exp.issues).toEqual([]);
    return { exp, lib, child };
  }

  it.each([true, false])("keeps equipment-only setup separate (other Product also referenced %s)", (other) => {
    const { exp } = progressive(
      undefined,
      {},
      {
        other: "last",
        configure(child, step) {
          child.nodes.unshift({
            id: "set",
            kind: "op",
            technique: techniqueId("set"),
            uses: ["box"],
            text: "Set for {thickness}.",
          });
          step.text = other ? "Pack {stock} with {liner} at {another}." : "Pack {stock} with {liner}.";
          step.after = ["set"];
        },
      },
    );
    expect(exp.batches).toEqual([]);
    for (const portion of ["thin", "thick"]) {
      expect(exp.nodes.find((n) => n.path === `${portion}/pack`)?.after).toEqual([`${portion}/set`]);
    }
  });

  it("does not take a share of the stock from a step that draws only utility water", () => {
    const { exp } = progressive(
      undefined,
      {},
      {
        configure(child, step) {
          child.nodes.unshift(
            { id: "water", kind: "input", product: productId("water"), utility: true },
            {
              id: "rinse",
              kind: "op",
              technique: techniqueId("rinse"),
              uses: ["box"],
              in: ["water"],
              text: "Rinse for {thickness}.",
            },
          );
          step.text = "Pack {stock} with {liner}.";
          step.after = ["rinse"];
        },
      },
    );
    expect(exp.batches).toEqual([]);
  });

  it("keeps ordinary inputs when separate ops depend on the same dimension of two Products", () => {
    const { exp, lib } = progressive(
      "thin",
      { per_batch: undefined },
      {
        other: "first",
        configure(child, step) {
          child.nodes.unshift({
            id: "reset",
            kind: "op",
            technique: techniqueId("reset"),
            uses: ["box"],
            text: "Reset for {another}.",
          });
          step.after = ["reset"];
        },
      },
    );
    expect(exp.batches).toEqual([]);
    expect(exp.nodes.filter((n) => n.node.id === "pack").map((n) => n.path)).toEqual(["thin/pack"]);
    expect(shoppingList(exp, lib).lines.find((l) => l.product === liner)?.totals).toEqual(["1 liner"]);
  });

  it.each([
    ["thin.1", "thin%2E1"],
    ["3/4", "3%2F4"],
    ["soft peaks", "soft peaks"],
    ["⅔ crème", "⅔ crème"],
    ["thin#2", "thin%232"],
  ])("keeps the %s share connected and prints the original state in the batch section", (lower, suffix) => {
    const { exp, lib } = progressive(lower, {}, { levels: [lower, "thick"] });
    const path = `batch:portion/pack@${suffix}`;
    for (const id of ["share0", "share1"]) {
      expect(exp.nodes.find((n) => n.path === id)?.inputs).toEqual([{ from: path, qty: parseQuantity("1 L") }]);
    }
    const printed = renderPrint(exp, lib, { sections: new Set(["batch:portion"]) });
    const method = printed.split("\nMethod")[1]!;
    expect(method).toContain("stock (shared batch)");
    expect(method).toContain(`with 1 liner per box batch until ${lower}.`);
    expect(method.indexOf("Pack ")).toBeLessThan(method.indexOf("Take out "));
    expect(printed).toContain("1 liner per box batch (total unknown");
  });

  it("distinguishes delimiters in state names from literal escape sequences in the same batch", () => {
    const lower = ["thin.1", "thin%2E1", "3/4", "3%2F4"];
    const { exp, lib } = progressive(lower, {}, { levels: [...lower, "thick"] });
    const ops = exp.nodes.filter((n) => n.node.id === "pack");
    expect(ops.map((n) => n.state.thickness)).toEqual(lower);
    expect(new Set(ops.map((n) => n.path)).size).toBe(lower.length);
    for (const [i, op] of ops.entries()) {
      expect(exp.nodes.find((n) => n.path === `share${i}`)?.inputs[0]?.from).toBe(op.path);
    }
    expect(shoppingList(exp, lib).lines.find((l) => l.product === liner)?.unquantified).toHaveLength(lower.length);
  });

  it("keeps the thin+1 step separate from the first addition to thin", () => {
    const { exp, lib, child } = progressive(
      undefined,
      {},
      {
        levels: ["thin", "thin+1", "thick"],
        configure(_child, step) {
          step.in = ["stock", { from: "liner", interject: { at: "30 s" } }];
          step.time = {
            attention: "passive",
            duration: { by: "thickness", thin: "1 min", "thin+1": "3 min", thick: "6 min" },
          };
        },
      },
    );
    expect([...lib.issues, ...graphIssues(child)]).toEqual([]);
    const last = "batch:portion/pack";
    const thin = last + "@thin";
    const next = last + "@thin+1";
    const plan = schedule(exp, lib);
    expect(plan.tasks).toMatchObject([
      { node: thin, additions: [{ from: "batch:portion/liner", at: -330 }] },
      { node: next, additions: [{ from: "batch:portion/liner", at: -270 }] },
      { node: last, additions: [{ from: "batch:portion/liner", at: -150 }] },
      { node: "serve" },
    ]);
    expect(validateTimeline(exp, lib, plan)).toEqual([]);
    const required = startPrerequisites(exp, lib, plan);
    expect(required.get(next)).toEqual([thin]);
    expect(required.get(last)).toContain(next);
    const replay = replan(exp, lib, plan, {
      now: -300,
      done: [{ node: thin, start: -370, end: -310 }],
      running: [{ node: next, start: -310 }],
    });
    expect(replay.tasks).toMatchObject([
      { node: thin, start: -370, end: -310, additions: [{ from: "batch:portion/liner", at: -340, cost: 15 }] },
      { node: next, start: -310, end: -190, additions: [{ from: "batch:portion/liner", at: -280, cost: 15 }] },
      { node: last, start: -180, end: 0, additions: [{ from: "batch:portion/liner", at: -150, cost: 15 }] },
      { node: "serve" },
    ]);
    expect(replay.issues).toEqual([]);
    expect(validateTimeline(exp, lib, replay)).toEqual([]);

    // A saved Cook that lost the middle step still needs it before the batch can continue.
    const incomplete = { ...plan, tasks: plan.tasks.filter((t) => t.node !== next) };
    expect(validateTimeline(exp, lib, incomplete)).toEqual([next + ": missing task"]);
    expect(startPrerequisites(exp, lib, incomplete).get(last)).toContain(next);
    expect(replan(exp, lib, incomplete, { now: 0, done: [], running: [] }).issues).toContain(next + ": missing task");
  });

  it("keeps a full per-batch draw when an earlier share skips the progressive operation", () => {
    const { exp, lib } = progressive("thick");
    const op = exp.nodes.find((n) => n.path === "batch:portion/pack")!;
    expect(op.inputs).toEqual([{ from: "batch:portion/stock", qty: "remainder" }, { from: "batch:portion/liner" }]);
    const timeline = { tasks: [{ kind: "step" as const, node: op.path, start: 0, end: 30, load: 100, resources: [] }] };
    for (const text of [renderExpansion(exp, lib), focusSteps(timeline, exp, lib)[0]?.text]) {
      expect(text).toContain("with 1 liner per box batch until thick.");
    }
  });

  it("counts each active progressive operation, including the one on the remaining share", () => {
    const { exp, lib } = progressive();
    const { req } = packing("2 L");
    const path = "batch:portion/pack";
    const capacity = new Map([
      [`${path}@thin`, req],
      [path, { ...req, demand: parseQuantity("1 L") }],
    ]);
    const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib);
    expect(result.issues).toBeUndefined();
    expect(result.list.lines.find((l) => l.product === liner)?.totals).toEqual(["3 liners"]);
    expect(exp.nodes.find((n) => n.path === path)?.inputs).toEqual([
      { from: `${path}@thin`, qty: "remainder" },
      { from: "batch:portion/liner" },
    ]);
    const unresolved = shoppingListForCooks([{ cook: "lunch", exp }], lib);
    expect(unresolved.list.lines.find((l) => l.product === liner)?.unquantified).toHaveLength(2);
  });

  it("shows per-batch equivalents on both progressive steps", () => {
    const { exp, lib } = progressive(undefined, { equivalent: { qty: "2 g" } });
    const source = exp.nodes.find((n) => n.path === "batch:portion/liner")!;
    expect(source.sharedPool).toBeUndefined();
    const tasks = ["batch:portion/pack@thin", "batch:portion/pack"].map((node, i): FocusTask => ({
      kind: "step",
      node,
      start: i * 30,
      end: (i + 1) * 30,
      load: 100,
      resources: [],
    }));
    const steps = focusSteps({ tasks }, exp, lib);
    expect(steps).toHaveLength(2);
    for (const step of steps) expect(step.text).toContain("1 liner (2 g) per box batch");
  });

  it("keeps a lower state's active operation when the highest state skips it", () => {
    const { exp, lib } = progressive("thin");
    const { req } = packing("1 L");
    const active = exp.nodes.filter((n) => n.node.id === "pack");
    expect(active.map((n) => n.state.thickness)).toEqual(["thin"]);
    const capacity = new Map([[active[0]!.path, req]]);
    const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib);
    expect(result.issues).toBeUndefined();
    expect(result.list.lines.find((l) => l.product === liner)?.totals).toEqual(["1 liner"]);
  });

  it("keeps both withdrawals on the surviving step when the higher state is skipped", () => {
    const { exp, lib } = progressive(
      "thin",
      {},
      {
        configure(_child, step) {
          step.storage = [{ condition: "fridge", max: "2 h" }];
        },
      },
    );
    const path = "batch:portion/pack@thin";
    expect(exp.nodes.filter((n) => n.batch).map((n) => n.inputs[0]?.from)).toEqual([path, path]);
    // Serve the first share directly and add the other five minutes later.
    const nodes = exp.nodes.map((n) =>
      n.path === "serve" ? { ...n, inputs: [{ from: "thin" }, { from: "thick", interject: { at: "5 min" } }] } : n,
    );
    const tasks: FocusTask[] = [
      { kind: "step", node: path, start: -420, end: -360, load: 100, resources: [], stored: "fridge" },
      {
        kind: "step",
        node: "serve",
        start: -360,
        end: 0,
        load: 100,
        resources: [],
        additions: [{ from: "thick", at: -60, cost: 15 }],
      },
    ];
    const [pack] = focusSteps({ tasks }, { ...exp, nodes }, lib);
    expect(pack?.text.match(/Refrigerate/g)).toHaveLength(1);
    expect(pack?.text.endsWith("Refrigerate this portion for up to 2 hr.")).toBe(true);
    for (const text of [pack?.text, renderPrint(exp, lib)]) {
      expect(text?.match(/Take out 1 l of the stock/g)).toHaveLength(2);
      expect(text).toContain("until thin.");
      expect(text).toContain("requested thick");
      expect(text).not.toContain("at thick");
    }
  });

  it("labels the requested lower state when its guard passes through an earlier preparation", () => {
    const { exp, lib } = progressive(
      "thick",
      {},
      {
        configure(child, step) {
          child.nodes.unshift({
            id: "mix",
            kind: "op",
            technique: techniqueId("combine"),
            in: ["stock"],
            text: "Mix {stock}.",
          });
          step.in = ["mix", "liner"];
          step.text = "Pack with {liner} until {thickness}.";
        },
      },
    );
    const path = "batch:portion/mix";
    expect(exp.nodes.find((n) => n.path === "thin")?.inputs[0]?.from).toBe(path);
    const [mix] = focusSteps(
      { tasks: [{ kind: "step", node: path, start: -60, end: 0, load: 100, resources: [] }] },
      exp,
      lib,
    );
    for (const text of [mix?.text, renderPrint(exp, lib), renderExpansion(exp, lib)]) {
      expect(text).toContain("requested thin");
      expect(text).not.toContain("at thin");
    }
  });

  it.each(["thin", "thick"])("uses the produced Product's %s guard regardless of parameter order", (guard) => {
    const first = progressive(guard, {}, { other: "first" });
    const last = progressive(guard, {}, { other: "last" });
    expect(implementationId(FORMAT, first.child)).toBe(implementationId(FORMAT, last.child));
    for (const { exp, lib } of [first, last]) {
      const active = exp.nodes.filter((n) => n.node.id === "pack");
      expect(active.map((n) => n.state)).toEqual([{ thickness: guard, another: "thin" }]);
      expect(shoppingList(exp, lib).lines.find((l) => l.product === liner)?.unquantified).toHaveLength(1);
    }
  });

  it.each([false, true])(
    "shares whole preparation batches even when only the lower state packs (include liner %s)",
    (includeOptional) => {
      const { exp, lib } = progressive("thin", { optional: true }, { half: true, includeOptional });
      const { req } = packing("1 L");
      const path = "batch:portion/pack@thin";
      const capacity = new Map([[path, { ...req, perBatch: [] }]]);
      const result = shoppingListForCooks([{ cook: "lunch", exp, capacity }], lib);
      expect(result.list.lines.find((l) => l.product === liquid)?.totals).toEqual(["1 l"]);
      expect(exp.batches).toMatchObject([{ path: "batch:portion", made: parseQuantity("1 L") }]);
      expect(exp.nodes.filter((n) => n.node.id === "pack").map((n) => n.path)).toEqual([path]);
      expect(exp.nodes.find((n) => n.path === "thin")?.inputs).toEqual([{ from: path, qty: parseQuantity("1/2 L") }]);
      expect(exp.nodes.find((n) => n.path === "thick")?.inputs).toEqual([{ from: path, qty: parseQuantity("1/2 L") }]);
      expect(result.issues).toBeUndefined();
      expect(result.list.lines.find((l) => l.product === liner)?.totals).toEqual(
        includeOptional ? ["1 liner"] : undefined,
      );
    },
  );

  it("keeps an omitted liner optional when an earlier share still packs", () => {
    const { exp, lib } = progressive("thin", { optional: true }, { half: true, includeOptional: false });
    const path = "batch:portion/liner";
    expect(shoppingList(exp, lib).optional).toEqual([{ path, product: liner }]);
    expect(exp.dropped.find((d) => d.path === path)?.reason).toBe("optional");
    const printed = renderPrint(exp, lib);
    expect(printed).toContain("Optional portions omitted (other uses still apply): liner.");
    expect(printed).toContain("until thin. (Skip the optional addition unless prepared separately.)");
  });

  it.each(["optional", "state-guard"])("an ordering edge can't keep a skipped %s liner in the recipe", (skip) => {
    const rest = {
      id: "rest",
      kind: "op",
      technique: techniqueId("rest"),
      after: ["liner", "stock"],
      in: ["pack"],
      text: "Rest.",
    };
    const recipe = portion({}, { when: { wrapping: "packed" } }, [rest]);
    recipe.params.wrapping = { kind: "state", default: "packed" };
    recipe.outputs.out = { from: "rest" };
    expect(graphIssues(recipe)).toEqual([]);
    const lib = buildLibrary([
      Bundle.parse({
        format: FORMAT,
        implementations: [recipe],
        products: [
          { id: liquid, name: "Stock", slug: "stock", conversions: [{ qty: "1 L", equals: "1000 g" }] },
          { id: liner, name: "Liner", slug: "liner", allergens: ["egg"] },
        ],
      }),
    ]);
    const facts = new Map([[liquid, new Map([["protein_g", rat(1)]])]]);
    const active = expand(lib, recipe.id, { includeOptional: true });
    expect(active.nodes.find((n) => n.path === "rest")?.after).toEqual(["liner", "stock"]);
    expect(allergens(active, lib).get("egg")).toEqual([liner]);
    expect(nutrition(active, lib, facts).gaps.map((g) => g.path)).toEqual(["liner"]);

    const exp = expand(lib, recipe.id, {
      includeOptional: skip === "state-guard",
      params: { wrapping: skip === "state-guard" ? "loose" : "packed" },
    });
    expect(exp.issues).toEqual([]);
    expect(shoppingList(exp, lib).lines.map((l) => l.product)).toEqual([liquid]);
    expect(allergens(exp, lib).has("egg")).toBe(false);
    expect(nutrition(exp, lib, facts).gaps).toEqual([]);
    expect(exp.nodes.some((n) => n.path === "liner")).toBe(false);
    expect(exp.nodes.find((n) => n.path === "rest")?.after).toEqual(["stock"]);
    expect(exp.dropped.find((d) => d.path === "liner")?.reason).toBe(
      skip === "state-guard" ? "state-unused" : "optional",
    );
  });

  it("allows a separate op to wait for the liner without consuming it again", () => {
    const waiting = { id: "wait", kind: "op", technique: techniqueId("wait"), after: ["liner"], text: "Wait." };
    expect(graphIssues(portion({}, {}, [waiting]))).toEqual([]);
    expect(graphIssues(portion({}, { in: ["stock"] }, [waiting]))).toEqual([
      expect.stringMatching(/^portion\/liner: per_batch/),
    ]);
    expect(graphIssues(portion({}, {}, [{ ...waiting, in: ["liner"] }]))).toEqual([
      expect.stringMatching(/^portion\/liner: per_batch/),
    ]);
  });

  it("rejects missing slots and ambiguous or partial draws", () => {
    for (const recipe of [
      portion({ per_batch: "tray" }),
      portion({}, { in: ["stock"] }),
      portion({}, { in: ["stock", { from: "liner", qty: "1 {liner}" }] }),
      portion({}, { in: ["liner", "stock"] }),
      portion({}, {}, [{ ...pack, id: "again" }]),
    ])
      expect(graphIssues(recipe)).toEqual([expect.stringMatching(/^portion\/liner: per_batch/)]);
  });

  it("renames the batch slot when inlining into a parent with a different box", () => {
    const child = portion();
    const parent = Implementation.parse({
      id: "parent",
      produces: child.produces,
      params: {},
      equipment: { box: { type: equipmentId("other") } },
      nodes: [
        {
          id: "soup",
          kind: "use",
          product: liquid,
          qty: "2 L",
          measured: "after",
          select: { implementation: child.id },
        },
      ],
      outputs: { out: { from: "soup" } },
    });
    const lib = buildLibrary([{ format: FORMAT, implementations: [child, parent] }]);
    const result = inlineSubRecipe(parent, "soup", lib);
    expect(result.nodes.find((n) => n.id === "liner")).toMatchObject({ qty: "1 {liner}", per_batch: "soup_box" });
  });
});
