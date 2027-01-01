import type { Node } from "@honestonions/recipe-schema";

/**
 * Each child input binding in source order. Different choice options may bind the same input.
 * @experimental
 */
export function bindingsOf(node: Node) {
  if (node.kind === "use") return Object.entries(node.bind ?? {});
  if (node.kind === "choice")
    return Object.values(node.options).flatMap((option) => ("bind" in option ? Object.entries(option.bind ?? {}) : []));
  return [];
}
