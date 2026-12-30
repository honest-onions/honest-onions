import {
  type Conversion,
  type OpNode,
  type Quantity,
  type Rational,
  type Term,
  ZERO,
  cmp,
  convertQuantity,
  isCanonicalQuantity,
  measureKey,
  parseQuantity,
  scaleQuantity,
} from "@honestonions/recipe-schema";
import { isPointQuantity } from "./amounts.ts";

/**
 * A single count, mass or volume that can establish the size of a batch.
 * @experimental
 */
export function isBatchQuantity(q?: Quantity): q is { readonly terms: readonly [Term] } {
  if (!isPointQuantity(q) || cmp(q.terms[0].lo, ZERO) < 0) return false;
  const key = measureKey(q.terms[0]);
  return key === "mass" || key === "volume" || key === "count" || key.startsWith("named:");
}

/**
 * Check the facts actually selected for a batch, whether scaling a recipe or measuring a fill.
 * @experimental
 */
export function convertBatchQuantity(q: Quantity, like: Quantity, facts: readonly Conversion[]) {
  if (!isPointQuantity(q) || !isPointQuantity(like)) return undefined;
  // Resolve precedence before checking precision. A ranged output can override a point density.
  return convertQuantity(
    q,
    like,
    facts.filter((f) => isCanonicalQuantity(f.qty) && isCanonicalQuantity(f.equals)),
    (f) => isBatchQuantity(parseQuantity(f.qty)) && isBatchQuantity(parseQuantity(f.equals)),
  );
}

/** The outputs a draw can name. A bare reference can denote any
 * declared port. An explicit reference must name one that exists.
 * @experimental
 */
export function operationPorts(op: OpNode, path: string, ref: string): readonly string[] | undefined {
  if (ref === path) return Object.keys(op.out ?? {});
  if (!ref.startsWith(path + ".")) return;
  const port = ref.slice(path.length + 1);
  if (port && op.out && Object.hasOwn(op.out, port)) return [port];
}

/**
 * A named operation output's declared amount, before applying the step's scale.
 * @experimental
 */
export function declaredPortQuantity(op: OpNode, port: string): Quantity | undefined {
  const declared = op.out?.[port]?.["qty"];
  return typeof declared === "string" && isCanonicalQuantity(declared) ? parseQuantity(declared) : undefined;
}

/**
 * How an amount follows the recipe's demand. Only an edge can be a share of its source.
 * @experimental
 */
export type Scaling = "linear" | "fixed" | "edge";

/**
 * An amount at the recipe's scale, carrying the demand's approximation unless the amount stays fixed.
 * @experimental
 */
export function scaled(q: Quantity, factor: Rational, approx: boolean, scaling: Scaling = "linear"): Quantity {
  if (scaling === "fixed" || (scaling === "edge" && q.terms.every((t) => t.unit === "%"))) return q;
  const s = scaleQuantity(q, factor);
  return approx ? { terms: s.terms.map((t) => ({ ...t, approx: true })) } : s;
}
