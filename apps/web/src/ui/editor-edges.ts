import { dependencies, nodeOfRef, refOf } from "@honestonions/engines/core";
import type { Node } from "@honestonions/recipe-schema";
import type { DrawnEdge } from "./recipe-graph.tsx";

/** The ids a node draws its data from: its `in`, not its `after` or control edges. */
export function inputsOf(node: Node): string[] {
  return "in" in node && node.in !== undefined ? node.in.map((item) => nodeOfRef(refOf(item))) : [];
}

/**
 * The draft's edges: one per dependency it has a node for, in node order, without duplicates. In review, an edge
 * that carries the same food on or shares it is marked as identity: a data edge from a step, or from an ingredient
 * two or more nodes draw on.
 */
export function edgesOf(nodes: readonly Node[], identity: boolean): DrawnEdge[] {
  const known = new Map(nodes.map((node) => [node.id, node]));
  const drawnBy = new Map<string, number>();
  const inputs = new Map<Node, Set<string>>();
  if (identity) {
    for (const node of nodes) {
      const sources = new Set(inputsOf(node));
      inputs.set(node, sources);
      for (const from of sources) drawnBy.set(from, (drawnBy.get(from) ?? 0) + 1);
    }
  }
  const seen = new Set<string>();
  const edges: DrawnEdge[] = [];
  for (const node of nodes) {
    const data = inputs.get(node);
    for (const from of dependencies(node)) {
      const key = `${from} ${node.id}`;
      if (!known.has(from) || seen.has(key)) continue;
      seen.add(key);
      const same = data?.has(from) && (known.get(from)?.kind === "op" || (drawnBy.get(from) ?? 0) >= 2);
      edges.push(same ? { from, to: node.id, identity: true } : { from, to: node.id });
    }
  }
  return edges;
}
