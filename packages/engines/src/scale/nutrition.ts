import {
  type Conversion,
  type Quantity,
  type Rational,
  type Term,
  ZERO,
  add,
  canonicalJson,
  cmp,
  convertQuantity,
  div,
  mul,
  parseQuantity,
  quantityRatio,
  rat,
  scaleQuantity,
} from "@honestonions/recipe-schema";
import { isPointQuantity } from "../core/amounts.ts";
import { type Expansion, type XNode, demandParam } from "../core/expand.ts";
import { type Library, conversionsOf, supportsState } from "../core/library.ts";
import { compareCodeUnits } from "../core/order.ts";

/**
 * Key a reviewed food by Product id alone for its bought form, or by that id and the full measured state.
 * @experimental
 */
export function nutritionKey(product: string, state?: Readonly<Record<string, string>>): string {
  return state && Object.keys(state).length ? canonicalJson([product, state]) : product;
}

/**
 * {@link nutritionKey} → nutrient id → amount per 100 g, in the nutrient's declared unit.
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
  readonly state?: Readonly<Record<string, string>>;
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

/**
 * Receive one selected ingredient before shopping combines demand by Product.
 * @experimental
 */
export type AddIngredient = (
  product: string,
  path: string,
  qty: Quantity | undefined,
  text?: string,
  state?: XNode["measuredState"],
) => void;

interface Ingredient {
  readonly product: string;
  readonly path: string;
  readonly qty: Quantity | undefined;
  readonly state: XNode["measuredState"];
  readonly row: ReadonlyMap<string, Rational> | undefined;
}

const GRAM = parseQuantity("1 g");
const SERVING = parseQuantity("1 {serving}");
const HUNDRED = rat(100);

type Portion = NutrientAmount | "unknown-portion" | "ambiguous-conversion";

// A range in the ingredient can be scaled, but a conversion needs a single ratio.
function pointFact({ qty, equals }: Conversion): boolean {
  return isPointQuantity(parseQuantity(qty)) && isPointQuantity(parseQuantity(equals));
}

/** Check single facts before pairs so a direct conversion always wins. */
function* alternatives(facts: readonly Conversion[]) {
  for (const fact of facts) yield [fact];
  for (const [i, first] of facts.entries()) {
    for (const second of facts.slice(i + 1)) yield [first, second];
  }
}

/** Converts one term and rejects conflicting Product facts instead of picking one. */
function gramsOf(term: Term, facts: readonly Conversion[]): Portion {
  if (term.bound) return "unknown-portion";

  const q = { terms: [term] };
  const convert = (via: readonly Conversion[]) => convertQuantity(q, GRAM, via, pointFact)?.terms[0];
  const direct = convert([]);
  if (direct) return { lo: direct.lo, hi: direct.hi ?? direct.lo, approx: direct.approx };

  let reference: { via: Conversion[]; grams: Term } | undefined;
  for (const via of alternatives(facts)) {
    const grams = convert(via);
    if (grams) {
      reference = { via, grams };
      break;
    }
  }
  if (!reference) return "unknown-portion";

  const { lo, hi = lo, approx } = reference.grams;
  let ambiguous = false;
  for (const via of alternatives(facts)) {
    if (via.length > reference.via.length) break;
    // Unrelated facts leave the reference conversion available. A matching fact
    // rejected by pointFact blocks that fallback, even if its lower bound is zero.
    const other = convert([...via, ...reference.via]);
    if (!other) return "unknown-portion";
    // Compare both ends, including ingredient ranges starting at zero.
    if (cmp(lo, other.lo) !== 0 || cmp(hi, other.hi ?? other.lo) !== 0) ambiguous = true;
  }
  return ambiguous ? "ambiguous-conversion" : { lo, hi, approx };
}

// Match the measures the converter reads on each side, even on compound defaults.
// Only the precedence check uses this projection. Weight conversion checks the full fact.
function factMeasure(text: string): Quantity {
  return { terms: parseQuantity(text).terms.slice(0, 1) };
}

/** Keep the first applicable state override per measure pair, retaining competing defaults for the ambiguity check. */
function portionFacts(lib: Library, { product, state }: Ingredient) {
  const facts = conversionsOf(lib, product, state);
  if (!facts.some((fact) => "state" in fact)) return facts;
  const selected: typeof facts = [];
  for (const fact of facts) {
    const from = factMeasure(fact.qty);
    const to = factMeasure(fact.equals);
    // conversionsOf puts nearer Products first, then each Product's matching state facts before its defaults.
    const prior = selected.find((candidate) => convertQuantity(from, to, [candidate]));
    if (!prior || (!("state" in prior) && !("state" in fact))) selected.push(fact);
  }
  return selected;
}

/** Combines all terms of an ingredient without substituting a partial portion. */
function portionOf(lib: Library, ingredient: Ingredient): Portion {
  const { qty } = ingredient;
  if (!qty || qty.terms.length === 0) return "unknown-portion";

  const facts = portionFacts(lib, ingredient);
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
  if (!isPointQuantity(qty) || qty.terms[0].approx) return undefined;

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
  visitNode: (n: XNode, add1: AddIngredient) => void,
  requested: readonly string[],
): NutritionEstimate {
  const ingredients: Ingredient[] = [];
  for (const node of exp.nodes) {
    visitNode(node, (product, path, qty, _text, state) => {
      const supported = !state || supportsState(lib.products.get(product), state);
      const row = supported ? facts.get(nutritionKey(product, state)) : undefined;
      ingredients.push({ product, path, qty, state, row });
    });
  }

  // Only selected foods can add nutrients beyond those explicitly requested.
  const ids = new Set(requested);
  for (const { row } of ingredients) {
    if (row) {
      for (const id of row.keys()) ids.add(id);
    }
  }
  const nutrients = [...ids].sort(compareCodeUnits);

  const sums = new Map<string, NutrientAmount>();
  const gaps: NutritionGap[] = [];

  for (const ingredient of ingredients) {
    const { product, path, state, row } = ingredient;
    const at = { path, product, ...(state && { state }) };
    if (!row || (row.size === 0 && requested.length === 0)) {
      gaps.push({ ...at, reason: "unmapped-product" });
      continue;
    }

    const grams = portionOf(lib, ingredient);
    if (typeof grams === "string") {
      gaps.push({ ...at, reason: grams });
      continue;
    }

    for (const nutrient of nutrients) {
      const value = row.get(nutrient);
      if (value === undefined) {
        gaps.push({ ...at, reason: "missing-nutrient", nutrient });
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
