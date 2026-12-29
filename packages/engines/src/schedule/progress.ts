import type { Progress, Timeline } from "./model.ts";

/**
 * A task runs from its first step or timer start until its first `step-done`. If no start occurred by
 * then, use its planned length. Ignore events after the cutoff or outside the stored timeline.
 * Times supplied by the caller are milliseconds since the epoch.
 * @experimental
 */
export function progressOf(
  timeline: Pick<Timeline, "tasks">,
  serveBy: number,
  at: number,
  events: readonly { type: string; node: string | null; at: number }[],
): Progress {
  const planned = new Map(timeline.tasks.map((task) => [task.node, task]));
  const secondsFrom = (when: number) => Math.round((when - serveBy) / 1000);
  const starts = new Map<string, number>();
  const ends = new Map<string, number>();
  const earliest = (seen: Map<string, number>, node: string, when: number) => {
    const first = seen.get(node);
    if (first === undefined || when < first) seen.set(node, when);
  };
  for (const event of events) {
    // Compare instants before rounding. A late event can share a timeline second with the cutoff or completion.
    if (event.at > at) continue;
    const node = event.node;
    if (node === null || !planned.has(node)) continue;
    if (event.type === "step-start" || event.type === "timer-start") earliest(starts, node, event.at);
    if (event.type === "step-done") earliest(ends, node, event.at);
  }
  const done: { node: string; start: number; end: number }[] = [];
  const running: { node: string; start: number }[] = [];
  for (const task of timeline.tasks) {
    const startedAt = starts.get(task.node);
    const doneAt = ends.get(task.node);
    if (doneAt !== undefined) {
      const end = secondsFrom(doneAt);
      const start =
        startedAt !== undefined && startedAt <= doneAt ? secondsFrom(startedAt) : end - (task.end - task.start);
      done.push({ node: task.node, start, end });
    } else if (startedAt !== undefined) {
      running.push({ node: task.node, start: secondsFrom(startedAt) });
    }
  }
  return { now: secondsFrom(at), done, running };
}
