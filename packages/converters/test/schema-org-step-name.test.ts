import { describe, expect, test } from "vitest";
import { fromSchemaOrg } from "../src/index.ts";

function convert(recipeInstructions: unknown) {
  return fromSchemaOrg(
    { "@type": "Recipe", name: "Mint Ice", recipeIngredient: ["Mint tea"], recipeInstructions },
    { retrieved: "2026-12-19" },
  );
}

describe("HowToStep names", () => {
  test.each(["", " \t\n ", "<p><br></p>"])("uses the name when text %j cleans to empty", (text) => {
    const bundle = convert({ "@type": "HowToStep", text, name: "Chill the tea.<br>Fill the tray." });
    expect(bundle.implementations[0]?.nodes).toMatchObject([{ text: "Chill the tea." }, { text: "Fill the tray." }]);
  });

  test("keeps named steps in order across nested sections and prefers usable text", () => {
    const bundle = convert([
      "Chill the tea.",
      {
        "@type": "HowToSection",
        itemListElement: [
          { "@type": "HowToStep", text: "<p>&nbsp;</p>", name: "Fill the tray." },
          {
            "@type": "HowToSection",
            itemListElement: { "@type": "HowToStep", text: "<b>Freeze until solid.</b>", name: "Freeze" },
          },
        ],
      },
      { "@type": "HowToStep", text: "", name: "Release the cubes." },
    ]);

    const [impl] = bundle.implementations;
    expect(impl?.maturity).toBe("L0");
    expect(impl?.nodes[0]).not.toHaveProperty("after");
    expect(impl?.nodes).toMatchObject([
      { id: "step-1", text: "Chill the tea.", provenance: { spans: ["src-mint-ice step 1"] } },
      { id: "step-2", text: "Fill the tray.", after: ["step-1"], provenance: { spans: ["src-mint-ice step 2"] } },
      { id: "step-3", text: "Freeze until solid.", after: ["step-2"], provenance: { spans: ["src-mint-ice step 3"] } },
      { id: "step-4", text: "Release the cubes.", after: ["step-3"], provenance: { spans: ["src-mint-ice step 4"] } },
    ]);
    expect(impl?.outputs).toEqual({ out: { from: "step-4" } });
  });

  test("rejects a recipe when neither text nor name provides an instruction", () => {
    expect(() => convert({ "@type": "HowToStep", text: " ", name: "<br>" })).toThrow("recipe has no instructions");
  });
});
