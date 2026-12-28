/** Scheduling metadata shared by timeline producers and renderers.
 * @experimental
 */
export type TaskAction =
  | { readonly kind: "step" }
  | { readonly kind: "storage"; readonly phase: "enter" | "exit" }
  | { readonly kind: "preheat" | "clean" | "move" | "wash"; readonly target: string };
