/** Scheduling metadata shared by timeline producers and renderers.
 * @experimental
 */
export type TaskAction =
  | { readonly kind: "step" }
  | { readonly kind: "storage"; readonly phase: "enter" | "exit"; readonly source: string }
  | { readonly kind: "preheat" | "clean" | "move" | "wash"; readonly target: string };

/** The equipment settings a task applies. A preheat sets only its target, even on an edited timeline.
 * @experimental
 */
export function taskSettings(
  task: TaskAction & { readonly settings?: Readonly<Record<string, string>> | undefined },
): Readonly<Record<string, string>> | undefined {
  const { settings } = task;
  if (task.kind !== "preheat" || !settings) return settings;
  const state = settings[task.target];
  return state !== undefined && Object.hasOwn(settings, task.target) ? { [task.target]: state } : undefined;
}
