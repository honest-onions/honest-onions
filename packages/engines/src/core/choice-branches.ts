// Decision paths and comparison picks are internal to core. The recipe and Cook formats still use one value per path.
import type { Node } from "@honestonions/recipe-schema";
import type { Decision } from "./expand.ts";
import type { Library } from "./library.ts";

interface DecisionPath {
  readonly first: Decision;
  readonly selected: Decision | undefined;
  readonly node: Node | undefined;
  readonly decision: Decision;
}

/**
 * Pair each inclusion with its actual option before projecting it into a cook's prompt or a recipe interface.
 * @experimental
 */
export function decisionPaths(lib: Library, decisions: readonly Decision[]): DecisionPath[] {
  const paths = new Map<string, { first: Decision; selected?: Decision }>();
  for (const d of decisions) {
    for (const member of d.members ?? [d]) {
      const previous = paths.get(member.path);
      if (previous) previous.selected = member;
      else paths.set(member.path, { first: member });
    }
  }
  return [...paths.values()].map(({ first, selected }) => {
    const id = first.path.slice(first.path.lastIndexOf("/") + 1);
    const node = lib.implementations.get(first.impl)?.nodes.find((n) => n.id === id);
    // Requiring inclusion can leave the actual option up to the cook.
    const decision = first.by === "parent" && selected ? selected : first;
    return { first, selected, node, decision };
  });
}

/**
 * During interface comparison, select an included option independently of its inclusion at the same path.
 * A cook's `omit` always skips the node, but a saved preference or default can select a literal `omit` ingredient.
 * @experimental
 */
export class BranchPicks {
  readonly choose: Readonly<Record<string, string>>;
  readonly included: ReadonlyMap<string, string>;

  constructor(choose: Readonly<Record<string, string>> = {}, included: ReadonlyMap<string, string> = new Map()) {
    this.choose = choose;
    this.included = included;
  }

  pick(path: string, option: string | null, optionalChoice = false): BranchPicks {
    if (optionalChoice && option !== null)
      return new BranchPicks({ ...this.choose, [path]: "include" }, new Map(this.included).set(path, option));
    return new BranchPicks({ ...this.choose, [path]: option ?? "omit" }, this.included);
  }
}
