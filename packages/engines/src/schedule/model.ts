import { type Interjection } from "@honestonions/recipe-schema";
import { type EquipmentRegistry, type ResolvedEquipment, type XNode } from "../core/index.ts";
import type { People, Person } from "./people.ts";
import { type StationData } from "./stations.ts";
import { type Limit, limitOfEntry } from "./storage.ts";

/** @experimental */
export type Mode = "jit" | "relaxed";

/**
 * [start, end] in seconds relative to serving; end ≤ 0.
 * @experimental
 */
export type Window = readonly [number, number];

/**
 * What the scheduler reads from a Technique lexicon; `Lexicon` from `@honestonions/techniques` fits.
 * @experimental
 */
export interface PollingLexicon {
  readonly contentId: string;
  readonly techniques: ReadonlyMap<
    string,
    {
      readonly slug?: string;
      readonly polling?: { readonly every: string; readonly cost: string } | undefined;
      readonly never_unattended?: true | undefined;
      readonly attention?: "active" | "passive" | "intermittent" | undefined;
    }
  >;
}

/** @experimental */
export interface ScheduleOptions {
  readonly mode?: Mode;
  /** The kitchen, resolved (#63), and the registry that says which types serve which slots. Without it, equipment is unconstrained. */
  readonly equipment?: { readonly kitchen: ResolvedEquipment; readonly registry: EquipmentRegistry };
  /** When the cook is present, as [start, end] pairs in seconds relative to serving: hands-on steps lie inside one window, and a passive step crosses a gap only when it is safe to leave. */
  readonly available?: readonly Window[];
  /** The Technique lexicon whose polling defaults an intermittent step may take. Without it, intermittent steps are hands-off. */
  readonly lexicon?: PollingLexicon;
  /** Stations (#349, #395): where each step works, how long a move between them takes, and the tethered techniques. */
  readonly stations?: StationData;
  /** Bind selected ops' place names to station ids and human service tasks to people by expanded path.
   * The planner still uses one cook lane. Individual windows are checked against that placement. */
  readonly service?: {
    readonly places?: ReadonlyMap<string, string>;
    readonly people?: People;
  };
  /** When each output is served, by output port: integer seconds relative to the deadline T = 0 (negative = before). An output not named is served at T. */
  readonly serveBy?: Readonly<Record<string, number>>;
}

/** @experimental */
export interface Task {
  /** Expanded node path. */
  readonly node: string;
  /** The Cook's explicit service bindings. Check timeline issues for availability conflicts. */
  readonly assignment?: { readonly station?: string; readonly person?: string; readonly unavailable?: true };
  readonly start: number;
  readonly end: number;
  /** Share of the cook, 0–100. */
  readonly load: number;
  /** Lanes: "cook" and the kitchen's equipment types this task occupies; stateful items are numbered when the kitchen has several ("oven 2"). */
  readonly resources: readonly string[];
  /** The duration's range in seconds; `max` absent when open-ended ("at least 4 h"). */
  readonly range: { readonly min: number; readonly max?: number };
  /** The state each stateful resource is in for this task, by resource: `{ oven: "375 [degF]" }`. */
  readonly settings?: Readonly<Record<string, string>>;
  /** Added by the scheduler, not a step of the recipe: a preheat or a temperature change. */
  readonly inferred?: true;
  /** The step says nothing about time, and its attention is the Technique's default from the lexicon. */
  readonly defaulted?: true;
  /** How long the output may wait, in seconds, when that limit is imputed (no storage max written) and the output does wait. */
  readonly imputedKeep?: number;
  /** The listed storage condition the output waits in, when it waits longer than it keeps as made. */
  readonly stored?: string;
  /** When the cook checks an intermittent step, in seconds relative to serving, ascending: spread evenly inside it, then moved later where two checks would collide. */
  readonly polls?: readonly number[];
  /** When food enters the running step, in time order; `from` is the expanded path it comes from. */
  readonly additions?: readonly Addition[];
}

/** @experimental */
export interface Addition {
  readonly from: string;
  /** Seconds relative to serving. */
  readonly at: number;
  /** The cook's seconds. */
  readonly cost: number;
}

/** @experimental */
export interface Goals {
  /** Freshness: wait divided by the quality allowance. The storage max still limits feasibility. */
  readonly F: number;
  /** Span: seconds from the first step with a cook load to T. */
  readonly S: number;
  /** Overload: seconds of full attention above 70% in each 20-minute window (5-minute grid), summed. */
  readonly O: number;
}

/** @experimental */
export interface Timeline {
  readonly mode: Mode;
  readonly tasks: readonly Task[];
  /** Storage tasks were appended to the placement without changing its dependencies. */
  readonly appendedStorage?: true;
  readonly goals: Goals;
  readonly issues: readonly string[];
  /** The content id of the Technique lexicon the schedule took its defaults from, when it had one. */
  readonly lexicon?: string;
}

/** @experimental */
export interface Progress {
  /** Seconds relative to serving, like Task.start. */
  readonly now: number;
  readonly done: readonly { readonly node: string; readonly start: number; readonly end: number }[];
  readonly running: readonly { readonly node: string; readonly start: number }[];
}

/** @experimental */
export const GRID = 300;

/** @experimental */
export const WINDOW = 1200;

/** @experimental */
export const CEILING = 0.7;

/** @experimental */
export const ADDITION_COST = 15;

/** @experimental */
export const RELAXED_STEP = 60;

/** @experimental */
export const RELAXED_REACH = 12 * 3600;

/** @experimental */
export const HOT_PAN_FRESHNESS = 10 * 60;

/** @experimental */
export const AS_MADE_MAX = limitOfEntry(undefined).max;

/** What an op needs of the kitchen for one recipe slot, before it is bound to types.
 * @experimental
 */
export interface Want {
  /** The slot's path. */
  readonly slot: string;
  /** The kitchen types that can serve it, the preferred first. */
  readonly lanes: readonly string[];
  readonly units: number;
}

/** The kitchen's items, per type: how many places each type has, and which types hold food between steps.
 * @experimental
 */
export interface Pools {
  readonly capacity: ReadonlyMap<string, number>;
  readonly vessels: ReadonlySet<string>;
}

/** Units taken of one kitchen type.
 * @experimental
 */
export interface Need {
  readonly lane: string;
  readonly capacity: number;
  readonly units: number;
  /** The recipe's vessel slots this need covers, by slot path, with each one's units. */
  readonly vessels?: ReadonlyMap<string, number>;
}

/** @experimental */
export interface Edge {
  readonly op: string;
  /** The producer's storage limit on the wait, in seconds; undefined if unlimited. */
  readonly max: number | undefined;
  /** The limit is imputed: no storage max was written for it. */
  readonly imputed?: boolean;
  /** An after-only dependency keeps the ordinary freshness allowance but draws no food for storage. */
  readonly orderOnly?: true;
  /** A food draw in the same cooking vessel. */
  readonly hotPan?: boolean;
  /** The food enters the consumer only while it runs, at these points; undefined when it is needed at the start. */
  readonly enters?: readonly Enter[];
  /** The state the consumer needs the food in when it starts ("temp 65-70 [degF]"), as its `in` item says (#29). */
  readonly requires?: readonly string[];
  /** When pipelining: seconds into the consumer when the producer's last item is needed ((n − 1) × cycle). */
  readonly pipelined?: number;
}

/** One input that interjects into an op.
 * @experimental
 */
export interface Enter {
  readonly from: string;
  readonly interject: Interjection;
}

/** Storage limit and serve-by time in seconds relative to T = 0.
 * @experimental
 */
export interface Deadline extends Limit {
  readonly at: number;
}

/** What an op needs of a stateful lane (an oven), as its slots say: the state (if named), whether it sets it, and how many places (racks).
 * @experimental
 */
export interface RawHeat {
  readonly lane: string;
  readonly state: string | undefined;
  readonly sets: boolean;
  /** A preheat: nothing else in the item while it heats. */
  readonly exclusive: boolean;
  readonly units: number;
}

/** @experimental */
export interface HeatNeed extends RawHeat {
  readonly state: string;
  /** Room to keep empty before the op when it starts a run of its state: the type's preheat, or the recipe's own preheat if longer. */
  readonly lead: number;
}

/** A heat need bound to one item of the lane.
 * @experimental
 */
export interface Heat {
  readonly lane: string;
  readonly item: number;
  readonly state: string;
  readonly sets: boolean;
  readonly units: number;
  readonly lead: number;
}

/** A control edge from an op: start when the other op starts (+offset), or finish together with it.
 * @experimental
 */
export interface Control {
  readonly kind: "start-when" | "finish-together";
  /** The path of the op this edge names. */
  readonly op: string;
  /** start-when only: seconds after that op starts. */
  readonly offset: number;
}

/** A stateful lane: each item's holds, and the type's preheat duration.
 * @experimental
 */
export interface Stateful {
  readonly items: readonly number[];
  readonly preheat: { readonly min: number; readonly typ: number; readonly max: number | undefined };
}

/** @experimental */
export type StatefulLanes = ReadonlyMap<string, Stateful>;

/** An intermittent op's polls: the seconds each check costs, and how many there are.
 * @experimental
 */
export interface Poll {
  readonly cost: number;
  readonly count: number;
}

/** @experimental */
export interface Op {
  readonly x: XNode;
  /** The human performer explicitly selected for this service step. */
  readonly person?: Person;
  dur: number;
  range: { readonly min: number; readonly max: number | undefined };
  load: number;
  readonly poll: Poll | undefined;
  /** The attention came from the lexicon, not the step. */
  readonly defaulted?: true;
  readonly needs: readonly Want[];
  heat: readonly HeatNeed[];
  /** Safe to leave while the cook is away (see `leaveSafe()`). */
  readonly safe: boolean;
  /** The inputs that interject into this op. */
  readonly enters: readonly Enter[];
  readonly preds: Edge[];
  readonly succs: Edge[];
  control: Control[];
  /** Set when the op makes a root output: that output's storage limit and serve-by time. */
  deadline?: Deadline;
  /** The longest a listed condition keeps the output, when that is longer than it keeps as made (#30). */
  ahead?: Limit;
  /** The output may wait that long: its edges and deadline carry `ahead` instead of the as-made limit. */
  stored?: true;
  /** Added by the scheduler, not a step of the recipe: a cleaning (#348). */
  readonly cleaning?: true;
  /** Task an appended storage step follows when moved, or null for serving. */
  readonly appendedTo?: string | null;
  /** The station the step works at, when stations are given. */
  readonly station?: string | undefined;
  /** The step's technique keeps the cook at its station (#396). */
  readonly tethered?: true | undefined;
  /** The step handles a raw Product directly (#422). */
  readonly raw?: true | undefined;
}

/** @experimental */
export interface Placed {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly load: number;
  readonly needs: readonly Need[];
  readonly heat: readonly Heat[];
  readonly inferred?: { readonly range: Task["range"] };
  /** A vessel kept for a waiting output, while placing: not a task. */
  readonly hold?: true;
  /** An addition to another task: a slice of the cook inside it. */
  readonly addition?: { readonly to: string; readonly from: string; readonly at: number; readonly cost: number };
  /** The station the step works at, when stations are given. */
  readonly station?: string | undefined;
  /** The step's technique keeps the cook at its station (#396). */
  readonly tethered?: true | undefined;
  /** The step handles a raw Product directly (#422). */
  readonly raw?: true | undefined;
}

/** @experimental */
export const rangeOf = (r: { readonly min: number; readonly max: number | undefined }): Task["range"] =>
  r.max === undefined ? { min: r.min } : { min: r.min, max: r.max };

/** A stateful item's lane name: the type, numbered when the kitchen has several ("oven 2").
 * @experimental
 */
export const resourceOf = (h: { readonly lane: string; readonly item: number }, stateful: StatefulLanes) =>
  (stateful.get(h.lane)?.items.length ?? 1) > 1 ? `${h.lane} ${h.item + 1}` : h.lane;

/** Which item of `lane` a task's resources name (the first, if none).
 * @experimental
 */
export function itemOf(lane: string, resources: readonly string[]): number {
  for (const r of resources) {
    if (r === lane) return 0;
    const n = r.startsWith(`${lane} `) ? Number(r.slice(lane.length + 1)) : NaN;
    if (Number.isInteger(n) && n >= 1) return n - 1;
  }
  return 0;
}

/**
 * Tolerance-lexicographic comparison in the mode's order: negative if `a` is better.
 * @experimental
 */
export function compareGoals(mode: Mode, a: Goals, b: Goals): number {
  const order: (keyof Goals)[] = mode === "jit" ? ["F", "S"] : ["O", "F", "S"];
  for (const g of order) {
    const [x, y] = [a[g], b[g]];
    const tol = g === "F" ? 0.05 * Math.max(x, y) : Math.max(600, 0.05 * Math.max(x, y));
    if (Math.abs(x - y) > tol) return x - y;
  }
  return 0;
}

/** The entry at `key`, which the caller knows is there: a missing one is a bug.
 * @experimental
 */
export function must<T>(map: ReadonlyMap<string, T>, key: string): T {
  const value = map.get(key);
  if (value === undefined) throw new Error(`schedule: no entry for ${key}`);
  return value;
}

/** @experimental */
export const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** @experimental */
export const cmpNums = (a: readonly number[], b: readonly number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
