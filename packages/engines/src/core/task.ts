import type { XNode } from "./expand.ts";
import { nodeOfRef } from "./graph.ts";
import { type Library, storageOf } from "./library.ts";
import { madeStorage } from "./storage.ts";

/** Scheduling metadata shared by timeline producers and renderers.
 * @experimental
 */
export type TaskAction =
  | { readonly kind: "step" }
  | { readonly kind: "storage"; readonly phase: "enter" | "exit"; readonly source: string }
  | { readonly kind: "preheat" | "clean" | "move" | "wash"; readonly target: string };

/** The Product and storage of a scheduled producer. Step storage takes precedence over the output and Product.
 * @experimental
 */
export function storedOutput(source: XNode, lib: Library) {
  const impl = lib.implementations.get(source.impl);
  // Split batches have distinct task paths (high@soft, high) but share the authored output op.
  const port = impl && Object.entries(impl.outputs).find(([, o]) => nodeOfRef(o.from) === source.node.id)?.[0];
  const product = port && impl.produces.find((x) => x.port === port)?.product;
  const storage =
    (source.node.kind === "op" ? source.node.storage : undefined) ??
    (port ? impl.outputs[port]?.storage : undefined) ??
    (product ? madeStorage(storageOf(lib, product)) : undefined);
  return { product, storage };
}
