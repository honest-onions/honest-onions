import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Bundle, parseStrictJson } from "@honestonions/recipe-schema";
import { loadLexicon } from "@honestonions/techniques";
import { type Expansion, type Library, buildLibrary, expand } from "../src/core/index.ts";
import {
  type ScheduleOptions,
  type Timeline,
  type Window,
  replan,
  schedule,
  validateTimeline,
} from "../src/schedule/index.ts";
import { productId } from "./references.ts";

const fixtures = join(import.meta.dirname, "../../../fixtures/recipes");
const lib = buildLibrary([Bundle.parse(parseStrictJson(readFileSync(join(fixtures, "stock.json"), "utf8")))]);

const H = 3600;
const D = 24 * H;
/** Two windows: the last 3 hours, and 4 hours that end `ahead` seconds before serving. */
const windows = (ahead: number): Window[] => [
  [-ahead - 4 * H, -ahead],
  [-3 * H, 0],
];
const keeps = (issues: readonly string[]) => issues.filter((i) => /but keeps/.test(i));

describe("storage steps in the stock and pie fixtures (#22)", () => {
  const lexicon = loadLexicon();
  const task = (tl: Timeline, node: string) => tl.tasks.find((t) => t.node === node)!;

  function checkRequiredStep(exp: Expansion, library: Library, opts: ScheduleOptions, node: string) {
    expect(exp.issues).toEqual([]);
    const tl = schedule(exp, library, opts);
    expect(tl.issues).toEqual([]);
    expect(validateTimeline(exp, library, tl, opts)).toEqual([]);
    const edited = { ...tl, tasks: tl.tasks.filter((t) => t.node !== node) };
    const missing = [node + ": missing task"];
    expect(validateTimeline(exp, library, edited, opts)).toEqual(missing);
    const progress = { now: tl.tasks[0]!.start, done: [], running: [] };
    expect(replan(exp, library, edited, progress, opts).issues).toEqual(missing);
    return tl;
  }

  it.each(["stock-chicken-brown-pressure-cooked", "stock-beef-brown-pressure-cooked"])(
    "%s keeps seven days in the fridge and needs a day to thaw when frozen",
    (id) => {
      const exp = expand(lib, id);
      // The cook can move the stock a day before serving and take it out at service.
      const options = (days: number): ScheduleOptions => ({
        lexicon,
        available: [
          [-days * D - 5 * H, -days * D],
          [-D, -D + 60],
          [-60, 0],
        ],
      });
      const chilled = schedule(exp, lib, options(7));
      expect(chilled.issues).toEqual([]);
      expect(task(chilled, "strain")).toMatchObject({ end: -7 * D, stored: "fridge" });
      expect(chilled.tasks.some((t) => t.node === "strain:exit")).toBe(false);
      const frozen = checkRequiredStep(exp, lib, options(8), "strain:exit");
      expect(task(frozen, "strain")).toMatchObject({ end: -8 * D, stored: "freezer" });
      expect(task(frozen, "strain:exit")).toMatchObject({
        start: -D,
        end: 0,
        kind: "storage",
        phase: "exit",
        source: "strain",
      });

      // Move stock preparation earlier while keeping the thaw at service. Twelve UCUM months span 365.25 days.
      const madeAhead = (days: number) => {
        const shift = (days - 8) * D;
        const tasks = frozen.tasks.map((t) =>
          t.node === "strain:exit" ? t : { ...t, start: t.start - shift, end: t.end - shift },
        );
        return validateTimeline(exp, lib, { ...frozen, tasks }, { lexicon });
      };
      expect(madeAhead(365)).toEqual([]);
      expect(madeAhead(366)).toEqual(["strain: freezer cannot cover this wait"]);
    },
  );

  it("serves fresh vegetable stock directly after straining", () => {
    const tl = schedule(expand(lib, "stock-vegetable-hearty"), lib, { lexicon });
    expect(tl.issues).toEqual([]);
    expect(task(tl, "strain").end).toBe(0);
    expect(task(tl, "strain").stored).toBeUndefined();
    expect(tl.tasks.some((t) => t.node === "strain:enter")).toBe(false);
  });

  it("cools the homemade vegetable stock for an hour before refrigerating it for tomorrow's corn risotto", () => {
    const exp = expand(lib, "risotto-corn-pressure-cooker", { choose: { stock: "vegetable-homemade" } });
    const available: Window[] = [
      [-D - 4 * H, -D],
      [-H, 0],
    ];
    const tl = checkRequiredStep(exp, lib, { lexicon, available }, "stock/strain:enter");
    const strain = task(tl, "stock/strain");
    expect(strain.stored).toBe("fridge");
    expect(task(tl, "stock/strain:enter")).toMatchObject({
      start: strain.end,
      end: strain.end + H,
      kind: "storage",
      phase: "enter",
      source: "stock/strain",
    });
    expect(task(tl, "stock/strain:enter").end).toBeLessThanOrEqual(-D);
    expect(task(tl, "rinse").start).toBeGreaterThanOrEqual(-H);
  });

  it.each(["pie-dough-old-fashioned", "pie-dough-gluten-free"])(
    "%s goes straight to rolling when fresh and needs tempering when made ahead",
    (id) => {
      const pie = buildLibrary([Bundle.parse(parseStrictJson(readFileSync(join(fixtures, "pie-dough.json"), "utf8")))]);
      const exp = expand(pie, "pie-shell-blind-baked", { select: { [productId("pie-dough")]: id } });
      const fresh = schedule(exp, pie);
      expect(fresh.issues).toEqual([]);
      expect(task(fresh, "dough/divide").end).toBe(task(fresh, "roll").start);
      expect(fresh.tasks.some((t) => t.node === "dough/divide:exit")).toBe(false);
      const available: Window[] = [
        [-D - 15 * 60, -D],
        [-(4 * H + 15 * 60), 0],
      ];
      const tl = checkRequiredStep(exp, pie, { available }, "dough/divide:exit");
      expect(task(tl, "dough/divide").stored).toBe("fridge, wrapped");
      // The recipe gives a temperature endpoint for tempering, without an estimated duration.
      expect(task(tl, "dough/divide:exit")).toMatchObject({
        end: task(tl, "roll").start,
        kind: "storage",
        phase: "exit",
        source: "dough/divide",
      });
    },
  );
});

describe("schedule: French onion soup made ahead (#374, #30)", () => {
  const exp = expand(lib, "french-onion-soup");
  const plan = (ahead: number) => schedule(exp, lib, { available: windows(ahead) });

  it.each([1, 2, 3])("the baked onions wait %i day(s) in the fridge, within its 3 days", (days) => {
    const tl = plan(days * D);
    expect(tl.tasks.find((t) => t.node === "bake_ajar")?.stored).toBe("fridge");
    expect(keeps(tl.issues)).toEqual([]);
  });

  it("5 days ahead is an issue: the fridge keeps it 3", () => {
    const tl = plan(5 * D);
    expect(keeps(tl.issues).some((i) => i.startsWith("bake_ajar: ") && /but keeps 72 h/.test(i))).toBe(true);
  });
});

describe("schedule: waffle batter made ahead (#381, #30)", () => {
  const buttermilk = buildLibrary([
    Bundle.parse(parseStrictJson(readFileSync(join(fixtures, "buttermilk.json"), "utf8"))),
  ]);
  const exp = expand(buttermilk, "waffles-whole-wheat-blender");

  it.each([1, 2, 3])("%i day(s) ahead: the bake is squeezed so the leavening stays in the last window", (days) => {
    const tl = schedule(exp, buttermilk, {
      available: [
        [-days * D - 25 * 60 - 30 * 60, -days * D - 30 * 60],
        [-30 * 60, 0],
      ],
    });
    const at = (suffix: string) => tl.tasks.find((t) => t.node.endsWith(suffix));
    expect(at("leaven")?.start).toBeGreaterThanOrEqual(-30 * 60);
    expect(at("bake")?.start).toBeGreaterThanOrEqual(-30 * 60);
    expect(tl.issues.filter((i) => /^(leaven|bake|finish): .*but keeps/.test(i))).toEqual([]);
  });
});

describe("schedule: buttermilk dry mix made ahead (#374, #30)", () => {
  const buttermilk = buildLibrary([
    Bundle.parse(parseStrictJson(readFileSync(join(fixtures, "buttermilk.json"), "utf8"))),
  ]);
  const exp = expand(buttermilk, "pancakes-light-fluffy");
  // The pancakes take about 16 minutes without the mix, so a 16 min 12 s window leaves no room to make it then.
  const plan = (ahead: number) =>
    schedule(exp, buttermilk, {
      available: [
        [-ahead - H, -ahead],
        [-972, 0],
      ],
    });

  it.each([1, 30, 90])("%i day(s) ahead: the mix waits in its airtight container, within its 3 months", (days) => {
    const tl = plan(days * D);
    const store = tl.tasks.find((t) => t.node === "mix/store");
    expect(store?.end).toBeLessThanOrEqual(-days * D);
    expect(store?.stored).toBe("airtight container");
    expect(keeps(tl.issues)).toEqual([]);
  });

  it("100 days ahead is an issue: the mix keeps 3 months", () => {
    const tl = plan(100 * D);
    expect(keeps(tl.issues).some((i) => i.startsWith("mix/store: ") && /but keeps 2191 h 30 min/.test(i))).toBe(true);
  });
});

describe("schedule: the blind-baked shell chills overnight (#374, #30)", () => {
  const pie = buildLibrary([Bundle.parse(parseStrictJson(readFileSync(join(fixtures, "pie-dough.json"), "utf8")))]);
  const exp = expand(pie, "pie-shell-blind-baked");

  it("shaped in the evening, it chills 2 h to overnight across the night and is baked in the morning", () => {
    const tl = schedule(exp, pie, {
      available: [
        [-16 * H, -12 * H],
        [-150 * 60, 0],
      ],
    });
    const chill = tl.tasks.find((t) => t.node === "chill");
    expect(tl.tasks.find((t) => t.node === "crimp")?.end).toBeLessThanOrEqual(-12 * H);
    expect(chill?.start).toBeLessThanOrEqual(-12 * H);
    expect(chill?.end).toBeGreaterThanOrEqual(-150 * 60);
    expect(tl.tasks.find((t) => t.node === "line")?.start).toBeGreaterThanOrEqual(-150 * 60);
    expect(tl.issues.filter((i) => !/intermittent/.test(i))).toEqual([]);
  });
});

describe("schedule: whipped cream made within 2 h (#374, #30)", () => {
  const cream = buildLibrary([
    Bundle.parse(parseStrictJson(readFileSync(join(fixtures, "whipped-cream.json"), "utf8"))),
  ]);
  const exp = expand(cream, "rhubarb-fool");
  // The last window holds only the assembly, so the cream is whipped at the end of the earlier one.
  const plan = (ahead: number) =>
    schedule(exp, cream, {
      available: [
        [-ahead - 150 * 60, -ahead],
        [-396, 0],
      ],
    });

  it.each([60, 90])("whipped %i minutes ahead, it waits in the fridge within its 2 h", (minutes) => {
    const tl = plan(minutes * 60);
    const whipped = tl.tasks.find((t) => t.node === "cream/high");
    expect(whipped?.end).toBeLessThanOrEqual(-minutes * 60);
    expect(whipped?.stored).toBe("fridge");
    expect(keeps(tl.issues)).toEqual([]);
  });

  it("3 hours ahead is an issue: whipped cream keeps 2 h", () => {
    const tl = plan(3 * H);
    expect(keeps(tl.issues).some((i) => i.startsWith("cream/high: ") && /but keeps 2 h$/.test(i))).toBe(true);
  });
});

describe("schedule: demi-glace and Old-Fashioned dough made ahead, then warmed or tempered (#374, #30)", () => {
  it.each([1, 3])("poutine, %i day(s) ahead: the demi-glace is stored, then warmed in the last window", (days) => {
    const both = buildLibrary(
      ["complex.json", "stock.json"].map((n) => Bundle.parse(parseStrictJson(readFileSync(join(fixtures, n), "utf8")))),
    );
    const tl = schedule(expand(both, "poutine-modern"), both, {
      available: [
        [-days * D - 6 * H, -days * D],
        [-H, 0],
      ],
    });
    expect(tl.tasks.find((t) => t.node === "demi/season")?.stored).toBe("fridge");
    const warm = tl.tasks.find((t) => t.node === "demi/season:exit");
    expect(warm?.start).toBeGreaterThanOrEqual(-H);
    expect(keeps(tl.issues)).toEqual([]);
  });

  it.each([1, 2])("Old-Fashioned dough, %i day(s) ahead: kept wrapped in the fridge, then tempered", (days) => {
    const pie = buildLibrary([Bundle.parse(parseStrictJson(readFileSync(join(fixtures, "pie-dough.json"), "utf8")))]);
    const tl = schedule(expand(pie, "pie-shell-blind-baked", { choose: { dough: "pie-dough-old-fashioned" } }), pie, {
      available: [
        [-days * D - 15 * 60, -days * D],
        [-(4 * H + 15 * 60), 0],
      ],
    });
    expect(tl.tasks.find((t) => t.node === "dough/divide")?.stored).toBe("fridge, wrapped");
    expect(tl.tasks.find((t) => t.node === "dough/divide:exit")?.start).toBeGreaterThanOrEqual(-(4 * H + 15 * 60));
    expect(keeps(tl.issues)).toEqual([]);
  });
});
