import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Bundle, Implementation, localReferenceId, parseStrictJson } from "@honestonions/recipe-schema";
import { buildLibrary, expand } from "../src/core/index.ts";
import { renderExpansion, renderImplementation } from "../src/render/index.ts";

const dir = join(import.meta.dirname, "../../../fixtures/recipes");
const lib = buildLibrary(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => Bundle.parse(parseStrictJson(readFileSync(join(dir, f), "utf8")))),
);

describe("service requirements", () => {
  it("keeps the guava pour at the table with no assigned role", () => {
    const impl = lib.implementations.get("guava-alinea")!;
    const pour = impl.nodes.find((n) => n.id === "pour")!;
    expect(pour).toMatchObject({
      kind: "op",
      place: "table",
      in: ["spoon_on", { from: "soda", qty: "5 [tbs_us] per {serving}" }],
      uses: ["siphon", "bowls"],
      time: { attention: "active", duration: "~5 min" },
      storage: [{ max: "0 s" }],
    });
    expect(pour).not.toHaveProperty("role");
    const exp = expand(lib, impl.id, { params: { servings: "4 {serving}" } });
    expect(exp.issues).toEqual([]);
    for (const text of [renderImplementation(impl, lib), renderExpansion(exp, lib)]) {
      expect(text).toContain("At the table, dispense about 5 tablespoons");
      expect(text).toContain("Place — table.");
      expect(text).not.toContain("Role —");
    }
  });

  it("shows the cook at the outdoor grill and guests finishing their own dishes", () => {
    const impl = Implementation.parse({
      id: "grilled",
      produces: [{ port: "out", product: localReferenceId("p", "grilled") }],
      params: {},
      nodes: [
        {
          id: "grill",
          kind: "op",
          technique: localReferenceId("t", "grill"),
          text: "Grill.",
          place: "outdoor-grill",
          role: "cook",
        },
        {
          id: "finish",
          kind: "op",
          technique: localReferenceId("t", "season"),
          text: "Season your own portion.",
          in: ["grill"],
          actor: "cook",
          role: "guest",
        },
      ],
      outputs: { out: { from: "finish" } },
    });
    const custom = { ...lib, implementations: new Map(lib.implementations).set(impl.id, impl) };
    const exp = expand(custom, impl.id);
    expect(exp.issues).toEqual([]);
    for (const text of [renderImplementation(impl, custom), renderExpansion(exp, custom)]) {
      expect(text).toContain("Place — outdoor grill. Role — cook.");
      expect(text).toContain("Role — guest.");
    }
  });
});
