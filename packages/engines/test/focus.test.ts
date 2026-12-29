import { equipmentId } from "./references.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Bundle, EquipmentSnapshot, EquipmentTypes, parseStrictJson } from "@honestonions/recipe-schema";
import { loadLexicon } from "@honestonions/techniques";
import {
  buildEquipmentRegistry,
  buildLibrary,
  expand,
  productName,
  resolveEquipment,
  referenceLabels,
} from "../src/core/index.ts";
import { focusSteps, renderFocus, stepText } from "../src/render/index.ts";
import { type Task, type Timeline, clock, fmt, schedule, setting, stationDataOf } from "../src/schedule/index.ts";

const root = join(import.meta.dirname, "../../..");
const dir = join(root, "fixtures/recipes");
const reference = join(root, "packages/reference-data");

const lib = buildLibrary(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => Bundle.parse(parseStrictJson(readFileSync(join(dir, f), "utf8")))),
);

const readReference = (file: string): unknown => parseStrictJson(readFileSync(join(reference, file), "utf8"));

const registry = buildEquipmentRegistry(EquipmentTypes.parse(readReference("equipment-types.json")).equipment_types);

const kitchen = resolveEquipment(
  EquipmentSnapshot.parse(readReference("kitchens/typical-us-apartment.json")),
  registry,
);

const stations = stationDataOf(readReference("stations.json"));
const lexicon = loadLexicon();

const labels = referenceLabels(lexicon, registry);
const format = {
  labels,
  clock: (at: number) => clock(at, 18 * 60),
  duration: fmt,
  setting,
};

const pasta = expand(lib, "spaghetti-carbonara-bacon");

function task(
  node: string,
  start: number,
  end: number,
  load: number,
  details: Pick<Task, "polls" | "additions" | "settings"> = {},
): Task {
  return {
    node,
    kind: "step",
    start,
    end,
    load,
    resources: load > 0 ? ["cook"] : [],
    range: { min: end - start, max: end - start },
    ...details,
  };
}

function timeline(tasks: readonly Task[]): Timeline {
  return {
    mode: "jit",
    tasks,
    goals: { F: 0, S: 0, O: 0 },
    issues: [],
  };
}

describe("focusSteps (#36)", () => {
  it.each(["menu-fall-dinner", "spaghetti-carbonara-bacon"])("shows the complete focus sequence for %s", (id) => {
    const exp = expand(lib, id);
    const tl = schedule(exp, lib, {
      mode: "jit",
      equipment: { kitchen, registry },
      lexicon,
      stations,
    });

    const steps = focusSteps(tl, exp, lib, labels);

    expect(steps.length).toBeGreaterThan(0);
    expect(steps.map((s) => s.node)).toEqual(tl.tasks.map((t) => t.node));
    expect(steps.map((s) => [s.start, s.end])).toEqual(tl.tasks.map((t) => [t.start, t.end]));

    const nodes = new Map(exp.nodes.map((n) => [n.path, n]));
    for (const step of steps) {
      const n = nodes.get(step.node);
      if (n?.node.kind === "op" && step.kind === "step") expect(step.text).toBe(stepText(n, exp, lib));
    }

    expect(renderFocus(steps, format)).toMatchSnapshot();
  });

  it("starts a passive timer for the placed duration, even when the range is open-ended", () => {
    const passive: Task = {
      ...task("rest", -900, -300, 0),
      range: { min: 120 },
    };

    const steps = focusSteps(timeline([passive]), pasta, lib, labels);

    expect(steps).toMatchObject([
      {
        node: "rest",
        timers: [{ duration: 600, label: expect.any(String) }],
        reminders: [],
      },
    ]);
    expect(steps[0]?.timers[0]?.label.length).toBeGreaterThan(0);
  });

  it("does not start a timer for active work or a zero-duration task", () => {
    const tl = timeline([task("prepare", -300, -120, 100), task("instant", -120, -120, 0)]);

    expect(focusSteps(tl, pasta, lib, labels).map((s) => s.timers)).toEqual([[], []]);
  });

  it("uses the scheduler's actual poll times, including checks moved to avoid collisions", () => {
    const tl = timeline([task("simmer", -600, 0, 10, { polls: [-480, -337, -120] })]);

    const [step] = focusSteps(tl, pasta, lib, labels);

    expect(step?.timers).toEqual([]);
    expect(step?.reminders.map((r) => r.at)).toEqual([-480, -337, -120]);
    expect(step?.reminders.map((r) => r.label)).toEqual([
      expect.stringMatching(/^Check /),
      expect.stringMatching(/^Check /),
      expect.stringMatching(/^Check /),
    ]);
  });

  it("does not invent polling times for an intermittent task without scheduled checks", () => {
    const tl = timeline([task("watch", -300, 0, 15)]);
    const [step] = focusSteps(tl, pasta, lib, labels);

    expect(step?.reminders).toEqual([]);
    expect(step?.timers).toEqual([]);
  });

  it("shows running work and excludes tasks ending exactly when the current step starts", () => {
    const tl = timeline([
      task("finished", -900, -300, 0),
      task("running", -600, -60, 0),
      task("current", -300, -180, 100),
      task("later", -120, 0, 100),
    ]);

    const steps = focusSteps(tl, pasta, lib, labels);
    const current = steps.find((s) => s.node === "current");

    expect(current?.meanwhile).toEqual([{ node: "running", label: expect.any(String), end: -60 }]);
  });

  it("shows simultaneous starts to each other without listing a step as its own parallel work", () => {
    const tl = timeline([task("short", -600, -300, 0), task("long", -600, 0, 0)]);

    const steps = focusSteps(tl, pasta, lib, labels);

    expect(steps.map((s) => s.meanwhile.map((m) => m.node))).toEqual([["long"], ["short"]]);
  });

  it("keeps an addition's source, scheduled time and cost alongside the running timer", () => {
    const tl = timeline([
      task("cook", -600, 0, 0, {
        additions: [
          { from: "prepared.port", at: -360, cost: 15 },
          { from: "reserved.port", at: -90, cost: 20 },
        ],
      }),
    ]);

    const [step] = focusSteps(tl, pasta, lib, labels);

    expect(step?.timers).toMatchObject([{ duration: 600 }]);
    expect(step?.interjections).toEqual([
      {
        from: "prepared.port",
        at: -360,
        cost: 15,
        text: expect.stringContaining("prepared.port"),
      },
      {
        from: "reserved.port",
        at: -90,
        cost: 20,
        text: expect.stringContaining("reserved.port"),
      },
    ]);
  });

  it("names an added ingredient using its resolved Product", () => {
    const source = pasta.nodes.find((n) => n.node.kind === "input" && n.product !== undefined);
    if (!source?.product) throw new Error("Expected a pasta ingredient");

    const tl = timeline([
      task("cook", -300, 0, 0, {
        additions: [{ from: source.path, at: -60, cost: 15 }],
      }),
    ]);

    const [step] = focusSteps(tl, pasta, lib, labels);

    expect(step?.interjections[0]?.text).toContain(productName(lib, source.product));
  });

  it("uses the expanded instruction at the cook's chosen scale", () => {
    const op = pasta.nodes.find((n) => n.node.kind === "op");
    if (!op) throw new Error("Expected a pasta operation");

    const tl = timeline([task(op.path, -120, 0, 100)]);
    const [step] = focusSteps(tl, pasta, lib, labels);

    expect(step?.text).toBe(stepText(op, pasta, lib));
    expect(step?.kind).toBe("step");
  });

  it("keeps scheduler-added work and its equipment settings without requiring a recipe node", () => {
    const preheat: Task = {
      ...task(`preheat@${equipmentId("oven")}`, -900, -300, 0, {
        settings: { [equipmentId("oven")]: "375 [degF]" },
      }),
      kind: "preheat",
      target: equipmentId("oven"),
      resources: [equipmentId("oven")],
    };

    const steps = focusSteps(timeline([preheat]), pasta, lib, labels);

    expect(steps).toMatchObject([
      {
        node: `preheat@${equipmentId("oven")}`,
        kind: "preheat",
        resources: [equipmentId("oven")],
        settings: { [equipmentId("oven")]: "375 [degF]" },
        timers: [{ duration: 600 }],
      },
    ]);
  });

  it("describes scheduled work from its action even with opaque event IDs", () => {
    const move: Task = { ...task("walk-17", -60, -30, 100), kind: "move", target: "stove" };
    const storage: Task = {
      ...task("keep-9", -30, 0, 100),
      kind: "storage",
      phase: "enter",
      source: "reserve_marinade",
    };
    expect(focusSteps(timeline([move, storage]), pasta, lib).map((step) => step.text)).toEqual([
      "move stove",
      "Put the food from reserve marinade into storage.",
    ]);
  });

  it("returns an empty sequence for an empty timeline", () => {
    expect(focusSteps(timeline([]), pasta, lib, labels)).toEqual([]);
  });

  it("leaves the timeline unchanged and produces the same sequence on repeated calls", () => {
    const tl = timeline([
      task("rest", -600, 0, 0),
      task("check", -300, -60, 10, {
        polls: [-240, -120],
        additions: [{ from: "source.port", at: -180, cost: 15 }],
      }),
    ]);
    const before = structuredClone(tl);

    const first = focusSteps(tl, pasta, lib, labels);
    const second = focusSteps(tl, pasta, lib, labels);

    expect(first).toEqual(second);
    expect(tl).toEqual(before);
  });
});

describe("renderFocus (#36)", () => {
  it("prints the deadline, timer, parallel work and prompts in chronological order", () => {
    const tl = timeline([
      task("rest", -900, 0, 0),
      task("simmer", -600, -60, 10, {
        polls: [-480, -120],
        additions: [{ from: "reserved.port", at: -300, cost: 15 }],
      }),
    ]);

    const text = renderFocus(focusSteps(tl, pasta, lib, labels), format);

    expect(text).toContain("serve by 18:00");
    expect(text).toContain("17:45");
    expect(text).toContain(`Start timer: ${fmt(900)}`);
    expect(text).toContain("Meanwhile:");
    expect(text).toContain("until 18:00");
    expect(text).toContain("Check ");
    expect(text).toContain("Add reserved.port");
    expect(text).toContain(fmt(15));

    const firstCheck = text.indexOf("17:52");
    const addition = text.indexOf("17:55");
    const secondCheck = text.indexOf("17:58");

    expect(firstCheck).toBeGreaterThan(-1);
    expect(addition).toBeGreaterThan(firstCheck);
    expect(secondCheck).toBeGreaterThan(addition);
  });

  it("uses the supplied serving deadline and preserves previous-day clock labels", () => {
    const tl = timeline([task("overnight", -7200, 0, 0)]);
    const text = renderFocus(focusSteps(tl, pasta, lib, labels), {
      ...format,
      clock: (at) => clock(at, 60),
    });

    expect(text).toContain("serve by 01:00");
    expect(text).toContain("23:00 (1 day before)");
  });

  it("uses the scheduler's equipment-setting formatter", () => {
    const preheat: Task = {
      ...task(`preheat@${equipmentId("oven")}`, -600, 0, 0, {
        settings: { [equipmentId("oven")]: "375 [degF]" },
      }),
      kind: "preheat",
      target: equipmentId("oven"),
      resources: [equipmentId("oven")],
    };

    const text = renderFocus(focusSteps(timeline([preheat]), pasta, lib, labels), format);

    expect(text).toContain(`oven @ ${setting("375 [degF]")}`);
    expect(text).toContain("(inferred)");
  });
});

it("places the carbonara mixing bowls at the counter between the stove and the sink", () => {
  // Both slots used the mixing-bowl alias. Their canonical bowl type now matches
  // the station data, so the cook needs both 30-second moves.
  const bowl = registry.byName.get("mixing-bowl")!;
  const slots = lib.implementations.get(pasta.root)?.equipment;
  expect(slots).toMatchObject({ fat_bowl: { type: bowl.id }, sauce_bowl: { type: bowl.id } });
  const tl = schedule(pasta, lib, { equipment: { kitchen, registry }, lexicon, stations });
  const moves = tl.tasks.filter((t) => t.kind === "move");
  expect(moves.map((t) => [t.node, t.end - t.start])).toEqual([
    ["move@stove", 30],
    ["move@counter", 30],
    ["move@sink", 30],
  ]);
  expect(moves[1]?.end).toBe(tl.tasks.find((t) => t.node === "strain_bacon")?.start);
  expect(moves[2]?.end).toBe(tl.tasks.find((t) => t.node === "drain")?.start);
});
