import { formatRational, parseQuantity, UNITS, type Bundle } from "@honestonions/recipe-schema";
import { bundleGraph } from "./eval.ts";
import { parse_ingredient } from "ingredient-parser-typescript";
import manifest from "../package.json" with { type: "json" };
import type { ConversionSource } from "./source.ts";

export const parser = {
  name: "ingredient-parser-typescript",
  version: manifest.devDependencies["ingredient-parser-typescript"],
  options: {
    lang: "en",
    string_units: true,
    volumetric_units_system: "us_customary",
    foundation_foods: false,
    quirks: "upstream",
  },
} as const;

/** Retain the parser's exact fractions and units. Never convert a suggestion into an authored quantity. */
export function suggestions(source: ConversionSource, parse = parse_ingredient) {
  return source.ingredients.map((text, index) => {
    const line = index + 1;
    try {
      const parsed = parse(text, parser.options);
      const preparation = parsed.preparation?.text;
      const amounts = parsed.amount.flatMap((item) => {
        const terms = "amounts" in item ? item.amounts : [item];
        return terms.map((a) => ({
          quantity: a.quantity.toString(),
          ...(a.RANGE && { maximum: a.quantity_max.toString() }),
          unit: a.unit.toString(),
          approximate: a.APPROXIMATE,
          ...(preparation && { measured: a.PREPARED_INGREDIENT ? "after" : "before" }),
          ...("amounts" in item && { compound: item.text }),
        }));
      });
      if (!amounts.length && !preparation) return { line, status: "missing" as const };
      const complete = amounts.length > 0 && amounts.every((a) => a.quantity && a.unit);
      return {
        line,
        status: complete ? ("parsed" as const) : ("partial" as const),
        amounts,
        ...(preparation && { preparation }),
      };
    } catch {
      return { line, status: "failed" as const };
    }
  });
}

export type Suggestions = ReturnType<typeof suggestions>;

export function hintPrompt(rows: Suggestions) {
  const usable = rows.filter((r) => "amounts" in r);
  return usable.length === 0
    ? ""
    : "\n\nOptional parser suggestions by ingredient line. Check each against the original line and all directions. Ignore contradictions. Keep original citations.\n" +
        JSON.stringify(usable);
}

/** Flag disagreements for inspection. A different amount can also mean a valid equivalent or a poor alignment. */
export function disagreements(lines: Suggestions, bundle: Bundle) {
  const inputs = bundleGraph(bundle).ingredients;
  return lines.flatMap((row) => {
    if (!("amounts" in row)) return [];
    const matches = inputs.filter((input) => input.lines?.includes(row.line));
    if (!matches.length) return [`Line ${row.line} has no cited input.`];
    const measures = matches.flatMap((input) => [
      { qty: input.qty, order: input.measured },
      { qty: input.equivalent, order: input.equivalentMeasured },
    ]);
    const conflict = row.amounts.some(
      (a) =>
        !measures.some(({ qty, order }) => {
          if (!qty || (order && a.measured && order !== a.measured)) return false;
          // Only compare units with an unambiguous spelling in the schema registry.
          const unit = [...UNITS.values()].find(
            (u) => u.singular === a.unit || u.plural === a.unit || u.code === a.unit,
          );
          return parseQuantity(qty).terms.some(
            (term) =>
              (!unit || unit.code === term.unit) &&
              formatRational(term.lo) === a.quantity &&
              (term.hi ? formatRational(term.hi) : undefined) === a.maximum,
          );
        }),
    );
    return conflict ? [`Line ${row.line} has a possible parser conflict in amount, unit or measurement order.`] : [];
  });
}
