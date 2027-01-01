// The unit words Cooklang recipes write, and the UCUM codes they stand for.

import { isNamedUnit } from "@honestonions/recipe-schema";

/** UCUM code -> the word export writes. */
export const COOKLANG_UNITS: ReadonlyMap<string, string> = new Map([
  ["mL", "ml"],
  ["cL", "cl"],
  ["dL", "dl"],
  ["L", "l"],
  ["[gal_us]", "gal"],
  ["[qt_us]", "qt"],
  ["[pt_us]", "pt"],
  ["[cup_us]", "cup"],
  ["[foz_us]", "fl oz"],
  ["[tbs_us]", "tbsp"],
  ["[tsp_us]", "tsp"],
  ["[cup_m]", "metric cup"],
  ["[tbs_m]", "metric tbsp"],
  ["[tsp_m]", "metric tsp"],
  ["mg", "mg"],
  ["g", "g"],
  ["kg", "kg"],
  ["[lb_av]", "lb"],
  ["[oz_av]", "oz"],
  ["s", "seconds"],
  ["min", "minutes"],
  ["h", "hours"],
  ["d", "days"],
  ["mo", "months"],
  ["mm", "mm"],
  ["cm", "cm"],
  ["[in_i]", "inch"],
  ["[degF]", "°F"],
  ["Cel", "°C"],
  ["%", "percent"],
]);

/** Import accepts aliases and the words written by the exporter, ignoring case. */
const UNIT_CODES = new Map([
  ["cups", "[cup_us]"],
  ["tablespoon", "[tbs_us]"],
  ["tablespoons", "[tbs_us]"],
  ["tbs", "[tbs_us]"],
  ["teaspoon", "[tsp_us]"],
  ["teaspoons", "[tsp_us]"],
  ["pound", "[lb_av]"],
  ["pounds", "[lb_av]"],
  ["lbs", "[lb_av]"],
  ["ounce", "[oz_av]"],
  ["ounces", "[oz_av]"],
  ["gram", "g"],
  ["grams", "g"],
  ["liter", "L"],
  ["liters", "L"],
  ["milliliter", "mL"],
  ["milliliters", "mL"],
  ["sec", "s"],
  ["secs", "s"],
  ["second", "s"],
  ["min", "min"],
  ["mins", "min"],
  ["minute", "min"],
  ["hr", "h"],
  ["hrs", "h"],
  ["hour", "h"],
  ["day", "d"],
  ["month", "mo"],
  ["inches", "[in_i]"],
]);
for (const [code, name] of COOKLANG_UNITS) UNIT_CODES.set(name.toLowerCase(), code);

/** The UCUM code (or named unit) a Cooklang unit word stands for, or undefined when it names none. */
export function unitCodeOf(word: string): string | undefined {
  const lower = word.trim().toLowerCase();
  const code = UNIT_CODES.get(lower);
  if (code !== undefined) return code;
  const named = `{${lower.replace(/s$/, "")}}`;
  return isNamedUnit(named) ? named : undefined;
}
