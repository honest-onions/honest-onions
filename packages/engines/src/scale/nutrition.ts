import {
  type Quantity,
  type Rational,
  type Term,
  ZERO,
  add,
  cmp,
  convertQuantity,
  div,
  mul,
  parseQuantity,
  quantityRatio,
  rat,
  scaleQuantity,
} from "@honestonions/recipe-schema";
import { type Expansion, demandParam } from "../core/expand.ts";
import { type Library, conversionsOf } from "../core/library.ts";
import type { XNode } from "../core/expand.ts";
import { compareCodeUnits } from "../core/order.ts";

/**
 * Product id → nutrient id → amount per 100 g, in the nutrient's declared unit.
 * @experimental
 */
export type NutritionFacts = ReadonlyMap<string, ReadonlyMap<string, Rational>>;

/**
 * Exact bounds in the same unit as the supplied nutrient fact.
 * @experimental
 */
export interface NutrientAmount {
  readonly lo: Rational;
  readonly hi: Rational;
  readonly approx: boolean;
}

/**
 * Nutrient ids include their units, for example protein_g or sodium_mg.
 * @experimental
 */
export type NutrientTotals = ReadonlyMap<string, NutrientAmount>;

/**
 * A selected ingredient whose contribution could not be established.
 * @experimental
 */
export interface NutritionGap {
  readonly path: string;
  readonly product: string;
  readonly reason: "unmapped-product" | "unknown-portion" | "ambiguous-conversion" | "missing-nutrient";
  readonly nutrient?: string;
}

/**
 * Known contributions and the coverage of the estimate.
 * @experimental
 */
export interface NutritionEstimate {
  readonly totals: NutrientTotals;
  readonly servings?: Rational;
  readonly perServing?: NutrientTotals;
  /** Why the prepared ingredients cannot reliably be divided among the root's servings. */
  readonly prepared?: "surplus" | "discard" | "multiple-outputs";
  readonly complete: boolean;
  readonly gaps: readonly NutritionGap[];
  readonly issues: readonly string[];
}

interface Ingredient {
  readonly product: string;
  readonly path: string;
  readonly qty: Quantity | undefined;
}

const GRAM = parseQuantity("1 g");
const SERVING = parseQuantity("1 {serving}");
const HUNDRED = rat(100);

type Portion = NutrientAmount | "unknown-portion" | "ambiguous-conversion";

/** Converts one term and rejects conflicting Product facts instead of picking one. */
function gramsOf(term: Term, facts: ReturnType<typeof conversionsOf>): Portion {
  if (term.bound) return "unknown-portion";

  const q = { terms: [term] };
  const direct = convertQuantity(q, GRAM, [])?.terms[0];
  if (direct) {
    return {
      lo: direct.lo,
      hi: direct.hi ?? direct.lo,
      approx: direct.approx,
    };
  }

  // Ask the canonical converter about each applicable fact independently.
  // Agreement is checked at both ends, including ranges starting at zero.
  const converted = convertQuantity(q, GRAM, facts)?.terms[0];
  if (!converted) return "unknown-portion";
  // Direct facts have precedence. With no direct match, check each possible
  // two-fact conversion using the same converter as the full Product.
  const agrees = (other: Term | undefined) =>
    !other || (cmp(converted.lo, other.lo) === 0 && cmp(converted.hi ?? converted.lo, other.hi ?? other.lo) === 0);
  let directFact = false;
  for (const fact of facts) {
    const other = convertQuantity(q, GRAM, [fact])?.terms[0];
    if (!agrees(other)) return "ambiguous-conversion";
    if (other) directFact = true;
  }
  if (!directFact) {
    for (const [i, first] of facts.entries()) {
      for (const second of facts.slice(i + 1)) {
        if (!agrees(convertQuantity(q, GRAM, [first, second])?.terms[0])) return "ambiguous-conversion";
      }
    }
  }

  return {
    lo: converted.lo,
    hi: converted.hi ?? converted.lo,
    approx: true,
  };
}

/** Combines all terms of an ingredient without substituting a partial portion. */
function portionOf(lib: Library, product: string, qty: Quantity | undefined): Portion {
  if (!qty || qty.terms.length === 0) return "unknown-portion";

  const facts = conversionsOf(lib, product);
  let lo = ZERO;
  let hi = ZERO;
  let approx = false;
  let unknown = false;

  for (const term of qty.terms) {
    const grams = gramsOf(term, facts);
    if (grams === "ambiguous-conversion") return grams;
    if (grams === "unknown-portion") {
      unknown = true;
      continue;
    }
    lo = add(lo, grams.lo);
    hi = add(hi, grams.hi);
    approx ||= grams.approx;
  }

  return unknown ? "unknown-portion" : { lo, hi, approx };
}

/** The root's scaled output when it declares an unambiguous serving count. */
function servingsOf(exp: Expansion, lib: Library): Rational | undefined {
  const root = lib.implementations.get(exp.root);
  const output = root && demandParam(root, "after");
  if (!output) return undefined;

  const qty = scaleQuantity(parseQuantity(output[1].default), exp.factor);
  const term = qty.terms[0];
  if (!term || qty.terms.length !== 1 || term.hi || term.bound || term.approx) {
    return undefined;
  }

  const servings = quantityRatio(qty, SERVING);
  return servings && cmp(servings, ZERO) > 0 ? servings : undefined;
}

/** Ingredients are counted before any portion is set aside. Only selected recipes can affect the yield. */
function preparedOnly(exp: Expansion, lib: Library): NutritionEstimate["prepared"] {
  if (exp.selections.some((s) => s.surplus)) return "surplus";
  if (exp.nodes.some((n) => n.node.kind === "discard")) return "discard";
  const multiple = (id: string) => (lib.implementations.get(id)?.produces.length ?? 0) > 1;
  if (multiple(exp.root) || exp.nodes.some((n) => multiple(n.impl))) return "multiple-outputs";
  return undefined;
}

/** Divides every known nutrient interval by the actual serving count. */
function perServingOf(totals: NutrientTotals, servings: Rational): NutrientTotals {
  const result = new Map<string, NutrientAmount>();
  for (const [id, amount] of totals) {
    result.set(id, {
      lo: div(amount.lo, servings),
      hi: div(amount.hi, servings),
      approx: amount.approx,
    });
  }
  return result;
}

/**
 * Estimates nutrients in the selected ingredients at the expansion's actual scale.
 * @experimental
 */
export function estimateNutrition(
  exp: Expansion,
  lib: Library,
  facts: NutritionFacts,
  visitNode: (n: XNode, add1: (product: string, path: string, q: Quantity | undefined, text?: string) => void) => void,
  requested: readonly string[],
): NutritionEstimate {
  const ingredients: Ingredient[] = [];
  for (const node of exp.nodes) {
    visitNode(node, (product, path, qty) => {
      ingredients.push({ product, path, qty });
    });
  }

  // Only selected Products can add nutrients beyond those explicitly requested.
  const ids = new Set(requested);
  for (const { product } of ingredients) {
    const row = facts.get(product);
    if (row) {
      for (const id of row.keys()) ids.add(id);
    }
  }
  const nutrients = [...ids].sort(compareCodeUnits);

  const sums = new Map<string, NutrientAmount>();
  const gaps: NutritionGap[] = [];

  for (const { product, path, qty } of ingredients) {
    const row = facts.get(product);
    if (!row || (row.size === 0 && requested.length === 0)) {
      gaps.push({ path, product, reason: "unmapped-product" });
      continue;
    }

    const grams = portionOf(lib, product, qty);
    if (typeof grams === "string") {
      gaps.push({ path, product, reason: grams });
      continue;
    }

    for (const nutrient of nutrients) {
      const value = row.get(nutrient);
      if (value === undefined) {
        gaps.push({ path, product, reason: "missing-nutrient", nutrient });
        continue;
      }

      const previous = sums.get(nutrient);
      const perGram = div(value, HUNDRED);
      sums.set(nutrient, {
        lo: add(previous?.lo ?? ZERO, mul(grams.lo, perGram)),
        hi: add(previous?.hi ?? ZERO, mul(grams.hi, perGram)),
        approx: (previous?.approx ?? false) || grams.approx,
      });
    }
  }

  const totals = new Map<string, NutrientAmount>();
  for (const id of nutrients) {
    const amount = sums.get(id);
    if (amount) totals.set(id, amount);
  }

  const prepared = preparedOnly(exp, lib);
  const servings = servingsOf(exp, lib);
  const issues = [
    ...exp.issues,
    ...gaps.map(
      (gap) => `${gap.path}: ${gap.product}: ${gap.reason}` + (gap.nutrient === undefined ? "" : ` (${gap.nutrient})`),
    ),
  ];

  return {
    totals,
    ...(prepared && { prepared }),
    ...(servings && { servings }),
    ...(servings && !prepared && { perServing: perServingOf(totals, servings) }),
    complete: issues.length === 0,
    gaps,
    issues,
  };
}
