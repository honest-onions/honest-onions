import { describe, expect, it } from "vitest";
import { Bundle, FORMAT, Implementation } from "@honestonions/recipe-schema";
import { buildLibrary, expand, extractSubRecipe, graphIssues, inlineWithLineage } from "../src/core/index.ts";
import { renderPrint, stepText } from "../src/render/index.ts";
import { productId, techniqueId } from "./references.ts";

const garlic = { id: "garlic", kind: "input", product: productId("garlic"), qty: "1 {clove}" };
const mince = { id: "mince", kind: "op", technique: techniqueId("mince"), in: ["garlic"], text: "Mince {garlic}." };
const spread = { id: "spread", kind: "op", technique: techniqueId("spread"), in: ["mince"], text: "Spread {mince}." };
const toast = Implementation.parse({
  id: "toast",
  produces: [{ port: "out", product: productId("toast") }],
  params: { batch: { kind: "scale", default: "1 {recipe}" } },
  nodes: [garlic, mince, spread],
  outputs: { out: { from: "spread" } },
});
const extract = (impl: Implementation) =>
  extractSubRecipe(impl, ["mince"], productId("minced-garlic"), "minced-garlic");
function library(...implementations: Implementation[]) {
  const products = ["garlic", "minced-garlic", "toast", "shallot"].map((slug) => ({
    id: productId(slug),
    slug,
    name: slug,
  }));
  const lib = buildLibrary([Bundle.parse({ format: FORMAT, products, implementations })]);
  expect(lib.issues).toEqual([]);
  for (const impl of implementations) expect(graphIssues(impl)).toEqual([]);
  return lib;
}

function instructions(lib: ReturnType<typeof library>, choose: Record<string, string> = {}) {
  const exp = expand(lib, toast.id, { choose });
  expect(exp.issues).toEqual([]);
  return exp.nodes.filter((n) => n.node.kind === "op").map((n) => stepText(n, exp, lib));
}

describe("instruction references across sub-recipe refactors", () => {
  it("keeps the minced clove distinct from garlic added to the parent after extraction", () => {
    const { parent, child } = extract(toast);
    const edited = Implementation.parse({
      ...parent,
      nodes: [
        ...parent.nodes.filter((n) => n.id !== "spread"),
        { ...garlic, qty: "20 g" },
        { ...spread, in: ["mince", "garlic"], text: "Spread {garlic}." },
      ],
    });
    const before = library(edited, child);
    const expected = ["Mince 1 clove garlic.", "Spread 20 g garlic."];
    expect(instructions(before)).toEqual(expected);
    const { implementation, lineage } = inlineWithLineage(edited, "mince", before);
    expect(instructions(library(implementation))).toEqual(expected);
    expect(lineage).toMatchObject([{ renamed: { garlic: "mince_garlic" } }]);
    expect(implementation.nodes.find((n) => n.id === "mince")).toMatchObject({
      in: ["mince_garlic"],
      text: "Mince {mince_garlic}.",
    });
    expect(instructions(before)).toEqual(expected);
  });

  it("retargets every parent reference to the renamed child result without editing prose or unrelated tokens", () => {
    const { parent, child } = extract(toast);
    const edited = Implementation.parse({
      ...parent,
      nodes: [
        { ...garlic, id: "mince", qty: "20 g" },
        { ...parent.nodes[0], id: "paste" },
        {
          ...spread,
          in: ["paste", "mince"],
          text: "Spread {paste}, {paste} and {mince}. Keep paste, {paste-2}, {paste.out}, {paste_mince}.",
          note: "{paste}",
        },
      ],
    });
    const { implementation } = inlineWithLineage(edited, "paste", library(edited, child));
    expect(implementation.nodes.find((n) => n.id === "spread")).toMatchObject({
      in: ["paste_mince_2", "mince"],
      text: "Spread {paste_mince_2}, {paste_mince_2} and {mince}. Keep paste, {paste-2}, {paste.out}, {paste_mince}.",
      note: "{paste}",
    });
  });

  it("keeps parent state and child choice references distinct, including the option's own text", () => {
    const { parent, child } = extract(toast);
    const choice = {
      id: "garlic",
      kind: "choice",
      default: "garlic",
      options: {
        garlic: { product: productId("garlic"), qty: "1 {clove}", qty_text: "{garlic}" },
        shallot: { product: productId("shallot"), qty: "5 g" },
      },
    };
    const variant = Implementation.parse({ ...child, nodes: [choice, mince] });
    const edited = Implementation.parse({
      ...parent,
      params: {
        ...parent.params,
        garlic: { kind: "state", default: "fine" },
        paste: { kind: "state", default: "thin" },
      },
      nodes: [
        { ...parent.nodes[0], id: "paste" },
        { ...spread, in: ["paste"], text: "Spread {paste}." },
      ],
    });
    const before = library(edited, variant);
    const expected = ["Mince 5 g shallot.", "Spread thin."];
    expect(instructions(before, { "paste/garlic": "shallot" })).toEqual(expected);
    const { implementation } = inlineWithLineage(edited, "paste", before);
    const after = library(implementation);
    expect(instructions(after, { paste_garlic: "shallot" })).toEqual(expected);
    expect(instructions(after)).toEqual(["Mince 1 clove garlic.", "Spread thin."]);
    expect(implementation.nodes.find((n) => n.id === "paste_garlic")).toEqual({ ...choice, id: "paste_garlic" });
  });

  it("avoids a parent state when moving a reference from the use to its result", () => {
    const { parent, child } = extract(toast);
    const edited = Implementation.parse({
      ...parent,
      params: { ...parent.params, mince: { kind: "state", default: "thinly" } },
      nodes: [
        { ...parent.nodes[0], id: "paste" },
        { ...spread, in: ["paste"], text: "Spread {paste} {mince}." },
      ],
    });
    const { implementation } = inlineWithLineage(edited, "paste", library(edited, child));
    expect(implementation.nodes.find((n) => n.id === "spread")).toMatchObject({
      in: ["paste_mince"],
      text: "Spread {paste_mince} {mince}.",
    });
  });

  it("resolves an inlined result named constructor as a node", () => {
    const { parent, child } = extract(toast);
    const paste = Implementation.parse({
      ...child,
      nodes: [garlic, { ...mince, id: "constructor" }],
      outputs: { out: { from: "constructor" } },
    });
    const edited = Implementation.parse({
      ...parent,
      nodes: [
        { ...parent.nodes[0], id: "paste" },
        { ...spread, in: ["paste"], text: "Spread {paste}." },
      ],
    });
    const before = library(edited, paste);
    expect(instructions(before)).toContain("Spread minced-garlic.");
    const { implementation } = inlineWithLineage(edited, "paste", before);
    expect(implementation.nodes.find((n) => n.id === "spread")).toMatchObject({
      in: ["constructor"],
      text: "Spread {constructor}.",
    });
    expect(instructions(library(implementation))).toContain("Spread the constructor.");
  });

  it.each([
    { declared: false, value: "{constructor}" },
    { declared: true, value: "smooth" },
  ])("prints $value in the step and endpoint according to the recipe's own state", ({ declared, value }) => {
    const time = { attention: "active", endpoint: { sensory: "{constructor}" } };
    const impl = Implementation.parse({
      ...toast,
      params: declared ? { ...toast.params, constructor: { kind: "state", default: "smooth" } } : toast.params,
      nodes: [garlic, { ...mince, text: "Mince {constructor}.", time }, spread],
    });
    const lib = library(impl);
    const exp = expand(lib, impl.id);
    expect(exp.issues).toEqual([]);
    const printed = renderPrint(exp, lib);
    expect(printed).toContain(`until ${value}`);
    expect(printed).toContain(`Mince ${value}.`);
  });

  it("refuses to extract a step whose state reference would start naming its ingredient instead", () => {
    const original = Implementation.parse({
      ...toast,
      params: { ...toast.params, garlic: { kind: "state", default: "finely" } },
    });
    expect(instructions(library(original))[0]).toBe("Mince finely.");
    expect(() => extract(original)).toThrow(/extract: .*mince.*\{garlic\}/);
  });

  it("keeps node IDs across an extract and inline when only the parent uses the state name", () => {
    const original = Implementation.parse({
      ...toast,
      params: { ...toast.params, garlic: { kind: "state", default: "thinly" } },
      nodes: [garlic, { ...mince, text: "Mince." }, { ...spread, text: "Spread {garlic}." }],
    });
    const { parent, child } = extract(original);
    const { implementation } = inlineWithLineage(parent, "mince", library(parent, child));
    expect(implementation).toEqual(original);
  });
});

describe("state references in printed step details", () => {
  const endpoint = (details: object) => ({ time: { attention: "active", endpoint: details } });
  const withState = (impl: Implementation) =>
    Implementation.parse({ ...impl, params: { ...impl.params, texture: { kind: "state", default: "fine" } } });
  const print = (lib: ReturnType<typeof library>) => {
    const exp = expand(lib, toast.id);
    expect(exp.issues).toEqual([]);
    return renderPrint(exp, lib);
  };

  describe.each([
    { name: "sensory endpoint", fields: endpoint({ sensory: "{texture}" }), printed: "until fine" },
    { name: "sensory list", fields: endpoint({ sensory: ["dry", "{texture}"] }), printed: "until dry,fine" },
    { name: "measurable label", fields: endpoint({ measurable: { "{texture}": "1 g" } }), printed: "1 g for fine" },
    { name: "verbatim target", fields: endpoint({ measurable: "${texture}" }), printed: "until $fine" },
    {
      name: "verbatim threshold",
      fields: endpoint({ undershoot: { sign: "too coarse", below: "${texture}" } }),
      printed: "below $fine",
    },
    { name: "warning", fields: endpoint({ undershoot: "less than {texture}" }), printed: "less than fine" },
    {
      name: "warning sign",
      fields: endpoint({ overshoot: { sign: "past {texture}", above: "2 g" } }),
      printed: "past fine",
    },
    {
      name: "start note",
      fields: { control: [{ type: "start-when", from: "heat", note: "for {texture} pieces" }] },
      printed: "for fine pieces",
    },
  ])("$name", ({ fields, printed }) => {
    const heat = { id: "heat", kind: "op", technique: techniqueId("preheat"), text: "Heat the pan." };
    const original = Implementation.parse({
      ...toast,
      nodes: [garlic, ...("control" in fields ? [heat] : []), { ...mince, ...fields }, spread],
    });

    it("refuses an extract that would lose the step's state", () => {
      const recipe = withState(original);
      expect(print(library(recipe))).toContain(printed);
      expect(() => extract(recipe)).toThrow(/extract: .*mince.*\{texture\}/);
    });

    it("refuses an inline that would bind a literal placeholder to the parent's state", () => {
      const { parent, child } = extract(original);
      const edited = withState(parent);
      const before = library(edited, child);
      expect(print(before)).toContain(printed.replace("fine", "{texture}"));
      expect(() => inlineWithLineage(edited, "mince", before)).toThrow(/inline: .*mince.*\{texture\}/);
    });
  });

  it("leaves unrelated prose, named units and literal node names alone and keeps the parent's state", () => {
    const original = withState(
      Implementation.parse({
        ...toast,
        nodes: [
          garlic,
          {
            ...mince,
            note: "{texture}",
            ...endpoint({
              sensory: "{spread}",
              measurable: { by: "{texture}", small: "1 {texture}" },
              undershoot: { sign: "{garlic}", below: "1 {texture}", above: "${texture}" },
              overshoot: { note: "{texture}", above: "${texture}" },
              extra: "{texture}",
            }),
          },
          { ...spread, ...endpoint({ sensory: "{texture} and {garlic}" }) },
        ],
      }),
    );
    const { parent, child } = extract(original);
    const extracted = library(parent, child);
    const { implementation } = inlineWithLineage(parent, "mince", extracted);
    expect(implementation).toEqual(original);
    for (const lib of [library(original), extracted, library(implementation)]) {
      const printed = print(lib);
      expect(printed).toContain("until 1 texture for small; {spread}");
      expect(printed).toContain("not far enough (below 1 texture): {garlic}");
      expect(printed).toContain("until fine and {garlic}");
    }
  });
});
