import { type Interjection, parseQuantity } from "@honestonions/recipe-schema";
import { fmt } from "./fmt.ts";
import { seconds, num } from "./duration.ts";
import { ADDITION_COST, type Edge, type Enter, type Op, type Placed, cmpStr } from "./model.ts";

/** Whether an expanded edge interjects.
 * @experimental
 */
export const interjects = <E extends { readonly interject?: Interjection | undefined }>(
  e: E,
): e is E & { readonly interject: Interjection } => e.interject !== undefined;

/** Seconds after an op's start at which the input enters, when the op takes `actual` seconds (`typical` as planned). */
function pointsOf(interject: Interjection, typical: number, actual: number): number[] {
  const clamp = (s: number) => Math.min(actual, Math.max(0, Math.round(s)));
  if ("for" in interject) return [clamp(actual - seconds(interject.for))];
  if ("every" in interject) {
    const every = seconds(interject.every);
    if (every <= 0) return [];
    return Array.from({ length: Math.floor(typical / every) }, (_, i) => clamp((i + 1) * every));
  }
  const terms = parseQuantity(interject.at).terms;
  const share = terms.every((t) => t.unit === "%");
  const [term] = terms;
  if (share && term) return [clamp((typical * (num(term.lo) + num(term.hi ?? term.lo))) / 200)];
  return [clamp(seconds(interject.at))];
}

/** When an edge's food is first and last needed, in seconds after the consumer starts: both 0 unless it interjects.
 * @experimental
 */
export function lagOf(edge: Edge, consumer: Op, actual: number): { readonly first: number; readonly last: number } {
  const points = drawOffsets(edge, consumer, actual);
  return { first: Math.min(...points), last: Math.max(...points) };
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
  const points = (edge.enters ?? []).flatMap((e) => pointsOf(e.interject, consumer.dur, actual));
  return points.length ? points : [0];
}

/** An op's additions when it runs from `start` to `end`, as slices of the cook that fill what the op leaves free.
 * @experimental
 */
export function additionsOf(op: Op, start: number, end: number): Placed[] {
  return op.enters
    .flatMap((e) =>
      pointsOf(e.interject, op.dur, end - start).map((point) => {
        const cost = e.interject.cost === undefined ? ADDITION_COST : seconds(e.interject.cost);
        return { from: e.from, point, cost };
      }),
    )
    .sort((a, b) => a.point - b.point || cmpStr(a.from, b.from))
    .map(({ from, point, cost }, i): Placed => {
      // An addition due at the very end still happens inside the step.
      const at = Math.max(start, Math.min(start + point, end - cost));
      return {
        path: `${op.x.path}+${i + 1}`,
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
    if ("every" in interject && !pointsOf(interject, dur, dur).length)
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
