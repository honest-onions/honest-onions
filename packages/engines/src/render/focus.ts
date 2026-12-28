import type { Expansion, Library, TaskAction, XNode } from "../core/index.ts";
import { nodeOfRef, productName } from "../core/index.ts";

/**
 * The scheduled task fields focus mode consumes, with times in seconds relative to serving.
 * @experimental
 */
export type FocusTask = TaskAction & {
  readonly node: string;
  readonly start: number;
  readonly end: number;
  readonly load: number;
  readonly resources: readonly string[];
  readonly settings?: Readonly<Record<string, string>>;
  readonly polls?: readonly number[];
  readonly additions?: readonly {
    readonly from: string;
    readonly at: number;
    readonly cost: number;
  }[];
};

/**
 * A timer to start now, with its duration in seconds.
 * @experimental
 */
export interface FocusTimer {
  readonly duration: number;
  readonly label: string;
}

/**
 * Another task running when the current step starts.
 * @experimental
 */
export interface FocusRunning {
  readonly node: string;
  readonly label: string;
  readonly end: number;
}

/**
 * A scheduled check of an intermittent operation.
 * @experimental
 */
export interface FocusReminder {
  readonly at: number;
  readonly label: string;
}

/**
 * A scheduled addition to a running operation, including the cook's time in seconds.
 * @experimental
 */
export interface FocusInterjection {
  readonly at: number;
  readonly from: string;
  readonly cost: number;
  readonly text: string;
}

/**
 * One cook-facing instruction and the work to keep track of while completing it.
 * @experimental
 */
export interface FocusStep {
  readonly node: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly kind: TaskAction["kind"];
  readonly resources: readonly string[];
  readonly settings: Readonly<Record<string, string>>;
  readonly timers: readonly FocusTimer[];
  readonly meanwhile: readonly FocusRunning[];
  readonly reminders: readonly FocusReminder[];
  readonly interjections: readonly FocusInterjection[];
}

type StepText = (node: XNode, exp: Expansion, lib: Library) => string;

/**
 * Projects scheduled tasks into focus steps using the expanded recipe's shared text renderer.
 * @experimental
 */
export function buildFocusSteps(
  timeline: { readonly tasks: readonly FocusTask[] },
  exp: Expansion,
  lib: Library,
  stepText: StepText,
): FocusStep[] {
  const nodes = new Map(exp.nodes.map((n) => [n.path, n]));

  // schedule() already defines the order, including ties at the same start time.
  const occurrences = new Map<string, number>();
  const entries = timeline.tasks.map((task) => {
    const n = task.kind === "step" ? nodes.get(task.node) : undefined;
    const description =
      task.kind === "step"
        ? task.node
        : task.kind === "storage"
          ? `${task.phase} storage`
          : `${task.kind} ${task.target}`;
    // Repeated actions are numbered in timeline order, independently of event IDs.
    const count = task.kind === "step" || task.kind === "storage" ? 1 : (occurrences.get(description) ?? 0) + 1;
    if (task.kind !== "step" && task.kind !== "storage") occurrences.set(description, count);
    const action = description.replace(/[-_@/]+/g, " ") + (count === 1 ? "" : `#${count}`);
    const label = n?.node.kind === "op" ? `${n.node.technique.replaceAll("_", " ")} (${action})` : action;
    const text = n && (n.node.kind === "op" || n.node.kind === "discard") ? stepText(n, exp, lib) : action;
    return { task, label, text };
  });

  const sourceLabel = (from: string): string => {
    const source = nodes.get(nodeOfRef(from));
    // Keep a named output port distinguishable from the other outputs of its source.
    if (source?.product && source.path === from) return productName(lib, source.product);
    return from;
  };

  return entries.map((entry): FocusStep => {
    const { task, label, text } = entry;
    const duration = task.end - task.start;

    // Use the placed interval, which already reflects the scheduler's duration choices.
    const timers = task.load === 0 && task.polls === undefined && duration > 0 ? [{ duration, label }] : [];

    // Intervals are half-open. Simultaneous starts can see each other.
    const meanwhile = entries
      .filter((other) => other !== entry && other.task.start <= task.start && task.start < other.task.end)
      .map(({ task: running, label: runningLabel }) => ({
        node: running.node,
        label: runningLabel,
        end: running.end,
      }));

    const reminders = (task.polls ?? []).map((at) => ({
      at,
      label: `Check ${label}`,
    }));

    const interjections = (task.additions ?? []).map(({ from, at, cost }) => ({
      from,
      at,
      cost,
      text: `Add ${sourceLabel(from)} to ${label}`,
    }));

    return {
      node: task.node,
      start: task.start,
      end: task.end,
      text,
      kind: task.kind,
      resources: task.resources,
      settings: task.settings ?? {},
      timers,
      meanwhile,
      reminders,
      interjections,
    };
  });
}

/**
 * Formats focus steps with the caller's clock, duration and equipment-setting formatters.
 * @experimental
 */
export function renderFocus(
  steps: readonly FocusStep[],
  format: {
    readonly clock: (at: number) => string;
    readonly duration: (seconds: number) => string;
    readonly setting: (value: string) => string;
  },
): string {
  const lines = [`focus — serve by ${format.clock(0)}`];

  for (const [i, step] of steps.entries()) {
    const equipment = step.resources
      .filter((resource) => resource !== "cook")
      .map((resource) => {
        const state = step.settings[resource];
        return state === undefined ? resource : `${resource} @ ${format.setting(state)}`;
      });

    const inferred = step.kind !== "step" ? " (inferred)" : "";
    const lanes = equipment.length ? ` [${equipment.join(", ")}]` : "";

    lines.push("", `${i + 1}. ${format.clock(step.start)}  ${step.text}${inferred}${lanes}`);

    for (const timer of step.timers) lines.push(`   Start timer: ${format.duration(timer.duration)} — ${timer.label}`);

    if (step.meanwhile.length) {
      lines.push("   Meanwhile:");
      for (const running of step.meanwhile) lines.push(`     ${running.label} until ${format.clock(running.end)}`);
    }

    const prompts = [
      ...step.reminders.map((r) => ({ at: r.at, text: r.label })),
      ...step.interjections.map((a) => ({
        at: a.at,
        text: `${a.text} (${format.duration(a.cost)})`,
      })),
    ].sort((a, b) => a.at - b.at);

    for (const prompt of prompts)
      lines.push(`   ${format.clock(prompt.at)} (+${format.duration(prompt.at - step.start)})  ${prompt.text}`);
  }

  return lines.join("\n");
}
