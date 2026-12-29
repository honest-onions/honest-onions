import {
  type Implementation,
  type OpNode,
  isCanonicalQuantity,
  parseQuantity,
  toNumber,
} from "@honestonions/recipe-schema";
import type { Expansion, XNode } from "./expand.ts";
import type { TaskAction } from "./task.ts";

/** A declared way to reuse one set of vessels for two rounds of the same preparation.
 * @experimental
 */
export interface VesselRounds {
  readonly slot: string;
  readonly first: string;
  readonly last: string;
  readonly counts: readonly [number, number];
}

function count(value: unknown): number | undefined {
  if (typeof value !== "string" || !isCanonicalQuantity(value)) return undefined;
  const term = parseQuantity(value).terms[0];
  if (!term) return undefined;
  const n = toNumber(term.lo);
  return Number.isSafeInteger(n) && n > 0 && value === String(n) ? n : undefined;
}

/** Read the two-round option without restricting what an open equipment slot accepts.
 * @experimental
 */
export function declaredRounds(impl: Implementation, node: OpNode): VesselRounds | undefined {
  let result: VesselRounds | undefined;
  for (const slot of node.uses ?? []) {
    const spec = impl.equipment?.[slot];
    const plan = spec?.["two_rounds"];
    if (!spec?.type || spec.choice || !plan || typeof plan !== "object") continue;
    if (!("first" in plan && "last" in plan && "counts" in plan) || Object.keys(plan).length !== 3) continue;
    const { first, last, counts } = plan;
    if (typeof first !== "string" || typeof last !== "string" || first === last) continue;
    if (node.id !== first && node.id !== last) continue;
    if (!Array.isArray(counts) || counts.length !== 2) continue;
    const a = count(counts[0]);
    const b = count(counts[1]);
    if (!a || !b || count(spec.count) !== a + b) continue;
    if (result) return undefined;
    result = { slot, first, last, counts: [a, b] };
  }
  return result;
}

/** The stable path of the same step in the second round.
 * @experimental
 */
export const secondRound = (path: string) => `${path}#2`;

/** Map a scheduled round to the original instruction and its share of the portions.
 * @experimental
 */
export function roundInstructions(
  exp: Expansion,
  tasks: readonly { readonly node: string; readonly kind: TaskAction["kind"] }[],
) {
  const paths = new Set(tasks.filter((t) => t.kind === "step").map((t) => t.node));
  const instructions = new Map<string, { source: XNode; label: string }>();
  for (const source of exp.nodes) {
    const counts = source.rounds?.counts;
    const second = secondRound(source.path);
    if (!counts || !paths.has(second)) continue;
    const total = counts[0] + counts[1];
    instructions.set(source.path, { source, label: `Round 1, ${counts[0]} of ${total} portions` });
    instructions.set(second, { source, label: `Round 2, ${counts[1]} of ${total} portions` });
  }
  return instructions;
}
