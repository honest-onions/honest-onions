import { dependencies, nodeOfRef, productName, refOf, type Decision, type Library } from "@honestonions/engines/core";
import type { Node } from "@honestonions/recipe-schema";

interface Optional {
  path: string;
  node: Node;
  prefix: string;
  fixed: boolean;
  impl: string;
}

/** Identify optional steps before omission aliases them to their first input. Each use has its own paths. */
export function optionalChoices(decisions: readonly Decision[], lib: Library) {
  const options = new Map<string, Optional>();
  for (const d of decisions) {
    const at = d.path.lastIndexOf("/") + 1;
    const prefix = d.path.slice(0, at);
    const node = lib.implementations.get(d.impl)?.nodes.find((n) => n.id === d.path.slice(at));
    if (!node?.optional || d.options.length !== 2 || d.options[0] !== "omit" || d.options[1] !== "include") continue;
    options.set(d.path, { path: d.path, node, prefix, fixed: d.by === "parent", impl: d.impl });
  }
  const owners = new Map<string, string>();
  // Only propagate ownership while the output consists solely of this
  // optional branch. Once folded into a required base, subsequent steps
  // can still act on that base when the ingredient is left out.
  const merged = new Set<string>();
  const steps: Optional[] = [];
  for (const item of options.values()) {
    if (item.fixed) continue;
    if (item.node.kind === "op") steps.push(item);
    else if (item.node.kind === "input" || item.node.kind === "use") owners.set(item.path, item.path);
  }
  // A fold can take a required base and one optional topping. Two optional
  // branches feeding one step leave that step under its own control.
  let changed = true;
  while (changed) {
    changed = false;
    for (const { node, path, prefix } of steps) {
      if (node.kind !== "op" || owners.has(path)) continue;
      const sources = (node.in ?? [])
        .map((edge) => prefix + nodeOfRef(refOf(edge)))
        .filter((source) => options.has(source) && !merged.has(source));
      const owner = sources[0] === undefined ? undefined : owners.get(sources[0]);
      if (owner && sources.every((source) => owners.get(source) === owner)) {
        if (sources.length !== node.in?.length) merged.add(path);
        owners.set(path, owner);
        changed = true;
      }
    }
    // An optional preparation without ingredients (for example preheating)
    // belongs only when all of its consumers belong to the same ingredient.
    for (const { node, path, prefix, impl: implId } of steps) {
      if (node.kind !== "op" || node.in?.length || owners.has(path)) continue;
      const impl = lib.implementations.get(implId);
      const consumers = impl?.nodes.filter((n) => dependencies(n).includes(node.id)) ?? [];
      const first = consumers[0];
      const owner = first ? owners.get(prefix + first.id) : undefined;
      if (owner && consumers.every((n) => owners.get(prefix + n.id) === owner)) {
        owners.set(path, owner);
        changed = true;
      }
    }
  }
  const result = new Map<string, { label: string; group: string }>();
  for (const { node, path } of options.values()) {
    const label =
      node.kind === "input" || node.kind === "use"
        ? productName(lib, node.product)
        : node.kind === "op"
          ? node.text.trim() || "Optional step"
          : node.kind === "discard"
            ? "Discard"
            : node.id.replaceAll("_", " ").replaceAll("-", " ");
    result.set(path, { label, group: owners.get(path) ?? path });
  }
  // Distinguish repeated ingredients, including separate uses of a sub-recipe.
  const counts = new Map<string, number>();
  for (const { label } of result.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  const used = new Map<string, number>();
  for (const [path, info] of result) {
    if (counts.get(info.label) === 1) continue;
    const option = options.get(path);
    if (!option) continue;
    const component = option.prefix.slice(0, -1).replaceAll("/", " / ").replace(/[_-]+/g, " ");
    const context = component || lib.implementations.get(option.impl)?.name || "main recipe";
    const name = info.label + " (" + context + ")";
    const n = (used.get(name) ?? 0) + 1;
    used.set(name, n);
    info.label = n === 1 ? name : name + " " + String(n);
  }
  return result;
}
