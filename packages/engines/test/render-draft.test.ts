import { expect, it } from "vitest";
import { Implementation } from "@honestonions/recipe-schema";
import { draftStepWords } from "../src/render/index.ts";
import { productId, techniqueId } from "./references.ts";

const sugar = productId("sugar");
const names = { [sugar]: "brown sugar" };

const recipe = Implementation.parse({
  id: "tea",
  params: {
    guests: { kind: "scale", default: "3 {guest}" },
    style: { kind: "state", default: "strong" },
  },
  produces: [{ port: "tea", product: productId("tea") }],
  nodes: [
    { id: "sweet", kind: "input", product: sugar, qty: "2 g per {guest}" },
    { id: "style", kind: "input", product: sugar, qty: "50 g" },
    { id: "stir", kind: "op", technique: techniqueId("stir"), in: ["sweet"], text: "Stir {sweet} into {style} tea." },
    {
      id: "serve",
      kind: "op",
      technique: techniqueId("serve"),
      in: ["stir", { from: "style", qty: "5 g" }],
      text: "Serve {stir}.",
    },
  ],
  outputs: { tea: { from: "serve" } },
});
const stir = recipe.nodes.find((node) => node.kind === "op" && node.id === "stir")!;
if (stir.kind !== "op") throw new Error("Missing stir step");

it("uses default quantities and state before a node of the same name in a draft", () => {
  const words = draftStepWords(recipe, names);
  expect(words(stir)).toBe("Stir 6 g brown sugar into strong tea.");
  expect(words(stir, "{stir}, {missing}, {constructor}")).toBe("the stir, {missing}, {constructor}");
});

it("shows a partial draw in its original context without adding the amount twice", () => {
  const measured = {
    ...stir,
    text: "Stir 2 teaspoons of {sweet} into the tea.",
    in: [{ from: "sweet", qty: "1 g per {guest}" }],
  };
  const words = draftStepWords(
    { ...recipe, nodes: recipe.nodes.map((node) => (node === stir ? measured : node)) },
    names,
  );
  expect(words(measured)).toBe("Stir 2 teaspoons of brown sugar into the tea.");
  expect(words(measured, "{sweet}", measured.text.indexOf("{sweet}"))).toBe("brown sugar");
  expect(words(measured, "{sweet}")).toBe("3 g of the brown sugar");
});

it("keeps missing or ambiguous references literal when a draft cannot expand", () => {
  const duplicate = { ...recipe, nodes: [...recipe.nodes, { ...recipe.nodes[0]!, qty: "7 g" }] };
  const words = draftStepWords(duplicate, names);
  expect(words(stir)).toBe("Stir {sweet} into strong tea.");
  expect(words(stir, "{missing}")).toBe("{missing}");
  expect(draftStepWords({ ...recipe, outputs: {} }, names)(stir)).toBe("Stir brown sugar into strong tea.");
});
