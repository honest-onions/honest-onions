/**
 * Changes after the base and its ancestors, in the order their lineage records apply.
 * A Version describes changes from its first parent. A merge can discard a second parent's refactors.
 */
export function lineagePath(
  head: string,
  before: ReadonlySet<string>,
  firstParent: (id: string) => string | undefined,
): string[] {
  const path: string[] = [];
  for (let id: string | undefined = head; id !== undefined && !before.has(id); id = firstParent(id)) path.push(id);
  return path.reverse();
}
