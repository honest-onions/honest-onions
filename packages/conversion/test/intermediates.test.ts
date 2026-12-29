import { Bundle } from "@honestonions/recipe-schema";
import { describe, expect, test } from "vitest";
import { EXAMPLE_BUNDLE, EXAMPLE_SOURCE } from "../src/example.ts";
import {
  baseOf,
  candidates,
  coverageSvg,
  fitZipf,
  heldOutShare,
  namePrompt,
  namesToCover,
  parseNames,
  rank,
  rankedCsv,
  singletonShare,
} from "../src/intermediates.ts";
import { lexicon } from "../src/references.ts";
import { validateDraft } from "../src/validate.ts";

const draft = validateDraft(JSON.stringify(EXAMPLE_BUNDLE), EXAMPLE_SOURCE);
if (!draft.ok) throw new Error(draft.problems.join("\n"));
const impl = Bundle.parse(draft.bundle).implementations[0];
if (impl === undefined) throw new Error("no implementation");

describe("intermediate candidates", () => {
  test("are prepped ingredients and steps a later step takes from, not raw ingredients or the finished dish", () => {
    const nodes = candidates(impl).map((c) => c.node);
    const raw = impl.nodes.filter((n) => n.kind === "input" && n.prep === undefined).map((n) => n.id);
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.filter((n) => raw.includes(n))).toEqual([]);
    expect(nodes).not.toContain(impl.outputs["out"]?.from);
    const prompt = namePrompt("Garlic toast", impl, ["garlic"], draft.bundle.products)[1]?.content;
    expect(prompt).toContain(candidates(impl)[0]?.node);
    expect(prompt).toContain("butter = butter-unsalted");
    expect(prompt).toContain('step "mix"');
    expect(prompt).not.toMatch(/[pte]-[a-z0-9]{11}/);
  });

  test("renaming serve keeps the finished dish out of the intermediate list", () => {
    const serve = lexicon.techniques.get("t-zu44s7j5uxg")!;
    const before = serve.slug;
    const served = structuredClone(impl);
    served.nodes.push({ id: "finish", kind: "op", technique: serve.id, text: "Serve.", in: ["bake"] });
    served.outputs["out"] = { from: "finish" };
    try {
      serve.slug = "present";
      expect(candidates(served)).toEqual(candidates(impl));
    } finally {
      serve.slug = before;
    }
  });

  test("take names only for those nodes, with a known state and a well-formed base", () => {
    const [first, second] = candidates(impl).map((c) => c.node);
    const reply = JSON.stringify({
      names: [
        { node: first, base: "butter-garlic", state: "mixed" },
        { node: second, base: "Bad Name", state: "none" },
        { node: "nope", base: "garlic", state: "minced" },
      ],
    });
    expect([...parseNames(`\`\`\`json\n${reply}\n\`\`\``, impl)]).toEqual([[first, "butter-garlic, mixed"]]);
  });
});

describe("an ingredient whose prep leaves it raw", () => {
  test("is not an intermediate", () => {
    const node = impl.nodes.find((n) => n.kind === "input" && n.prep !== undefined)?.id;
    expect(node).toBeDefined();
    const reply = JSON.stringify({ names: [{ node, base: "garlic", state: "none" }] });
    expect([...parseNames(reply, impl)]).toEqual([]);
  });
});

describe("ranking", () => {
  const ranked = rank([["a", "a", "b"], ["a", "c"], ["a"]]);

  test("counts each name once per recipe, most used first, then by name", () => {
    expect(ranked).toEqual([
      { name: "a", uses: 3 },
      { name: "b", uses: 1 },
      { name: "c", uses: 1 },
    ]);
    expect(namesToCover(ranked, 0.5)).toBe(1);
    expect(namesToCover(ranked, 0.8)).toBe(2);
    expect(namesToCover(ranked, 1)).toBe(3);
    expect(singletonShare(ranked)).toBeCloseTo(2 / 3);
  });

  test("fits an exact Zipf series", () => {
    const fit = fitZipf([120, 60, 40, 30].map((uses, i) => ({ name: String(i), uses })));
    expect(fit.s).toBeCloseTo(1);
    expect(fit.c).toBeCloseTo(120);
    expect(fit.r2).toBeCloseTo(1);
  });

  test("writes names and counts as CSV, leaving out singletons, and draws the curve", () => {
    const csv = rankedCsv(rank([["onion, diced", "x"], ["onion, diced"]]));
    expect(csv).toBe("rank,base,state,recipes,cumulative_share\n1,onion,diced,2,0.6667\n");
    expect(coverageSvg(ranked)).toContain("80%: 2");
  });

  test("strips states, and measures what every second recipe's names already cover", () => {
    expect(["butter, melted", "roux"].map(baseOf)).toEqual(["butter", "roux"]);
    expect(heldOutShare([["a", "b"], ["a", "c", "a"], ["d"], ["b", "d"]])).toBeCloseTo(3 / 4);
    expect(heldOutShare([["a"]])).toBe(0);
  });
});
