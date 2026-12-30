import { type Interjection, parseQuantity } from "@honestonions/recipe-schema";
import { additionTimes, interjectionOffsets } from "../core/index.ts";
import { fmt } from "./fmt.ts";
import { seconds } from "./duration.ts";
import { type Edge, type Enter, type Op, type Placed, cmpStr, unusedTaskId } from "./model.ts";

/** Whether an expanded edge interjects.
 * @experimental
 */
export const interjects = <E extends { readonly interject?: Interjection | undefined }>(
  e: E,
): e is E & { readonly interject: Interjection } => e.interject !== undefined;

/** The producer's readiness deadline and its last draw, in seconds after the consumer starts.
 * @experimental
 */
export function lagOf(edge: Edge, consumer: Op, actual: number): { readonly first: number; readonly last: number } {
  const points = drawOffsets(edge, consumer, actual);
  return { first: edge.atStart === "after" ? 0 : Math.min(...points), last: Math.max(...points) };
}

/** Every time an edge draws its input, in seconds from the consumer's start.
 * @experimental
 */
export function drawOffsets(edge: Edge, consumer: Op, actual: number): number[] {
  if (edge.pipelined !== undefined) {
    // A step held up by a late producer runs longer, and needs its last item that much later.
    const at = edge.pipelined + Math.max(0, actual - consumer.dur);
    return [at];
  }
  if (!edge.enters) return [0];
  const points = edge.enters.flatMap((e) => interjectionOffsets(e.interject, consumer.dur, actual));
  return edge.atStart === "draw" || !points.length ? [0, ...points] : points;
}

/** An op's additions when it runs from `start` to `end`, as slices of the cook that fill what the op leaves free.
 * @experimental
 */
export function additionsOf(op: Op, start: number, end: number): Placed[] {
  return op.enters
    .flatMap((e) => additionTimes(e.interject, op.dur, start, end).map((time) => ({ from: e.from, ...time })))
    .sort((a, b) => a.point - b.point || cmpStr(a.from, b.from))
    .map(({ from, at, cost }, i): Placed => {
      const path = `${op.x.path}+${i + 1}`;
      return {
        path: op.reservedTaskIds ? unusedTaskId(path, op.reservedTaskIds) : path,
        start: at,
        end: at + cost,
        load: 100 - op.load,
        needs: [],
        heat: [],
        addition: { to: op.x.path, from, at, cost },
        station: op.station,
        tethered: op.tethered,
      };
    });
}

/** Problems with where an op's inputs interject: no additions at all, or a point past the step's duration.
 * @experimental
 */
export function additionIssues(path: string, dur: number, enters: readonly Enter[]): string[] {
  return enters.flatMap(({ from, interject }) => {
    if ("every" in interject && !interjectionOffsets(interject, dur, dur).length)
      return [`${path}: ${from} is added every ${interject.every}, which never comes in a ${fmt(dur)} step`];
    const late =
      "for" in interject
        ? seconds(interject.for) > dur
        : "at" in interject &&
          parseQuantity(interject.at).terms.every((t) => t.unit !== "%") &&
          seconds(interject.at) > dur;
    const when = "for" in interject ? `for the last ${interject.for}` : "at" in interject ? `at ${interject.at}` : "";
    return late ? [`${path}: ${from} is added ${when}, past the step's ${fmt(dur)}`] : [];
  });
}
