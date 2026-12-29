import {
  type Implementation,
  type OpNode,
  type Quantity,
  type StorageEntry,
  ONE,
  eq,
  isCanonicalQuantity,
  isNamedUnit,
  parsePer,
  parseQuantity,
  termToBase,
} from "@honestonions/recipe-schema";
import {
  type Expansion,
  type Library,
  type XNode,
  attentionIssues,
  canServe,
  nearestOps,
  nodeOfRef,
  slotTypes,
  sourcesOf,
  storageOf,
  madeStorage,
} from "../core/index.ts";
import { span, seconds, num } from "./duration.ts";
import { personFor } from "./people.ts";
import { stationFor, takesRaw, washTime } from "./stations.ts";
import { type Limit, limitOf, aheadOf, storageStep } from "./storage.ts";
import {
  type PollingLexicon,
  type ScheduleOptions,
  HOT_PAN_FRESHNESS,
  AS_MADE_MAX,
  type Want,
  type Pools,
  type Need,
  type Edge,
  type RawHeat,
  type Control,
  type Stateful,
  type StatefulLanes,
  type Poll,
  type Op,
  type Placed,
  must,
  cmpStr,
} from "./model.ts";
import { interjects, lagOf, additionIssues } from "./interjections.ts";
import { inRounds, shortage } from "./rounds.ts";

/** A required state as "key value" pairs, for messages ("temp 65-70 [degF]"). */
const statesOf = (state: Readonly<Record<string, string | readonly string[]>>): string[] =>
  Object.entries(state).map(([k, v]) => `${k} ${typeof v === "string" ? v : v.join(" or ")}`);

/** What `buildOps()` builds: the ops, and the paths of the steps it can't time and of those it treats as hands-off. */
interface BuiltOps {
  readonly ops: Map<string, Op>;
  readonly pools: Pools;
  readonly untimed: readonly string[];
  readonly serviceIssues: readonly string[];
  readonly intermittent: readonly string[];
}

/** The timeline's summary issues for a `buildOps()` result, in the order it has always reported them.
 * @experimental
 */
export function summaryIssues({ untimed, intermittent }: Pick<BuiltOps, "untimed" | "intermittent">): string[] {
  return [
    ...(intermittent.length
      ? [
          `${intermittent.length} intermittent step(s) are treated as hands-off without a Technique lexicon: ${intermittent.join(", ")}`,
        ]
      : []),
    ...(untimed.length ? [`${untimed.length} step(s) have no duration and take no time: ${untimed.join(", ")}`] : []),
  ];
}

/** Storage timing with the same cook load and checks used for ordinary steps.
 * @experimental
 */
export function storageWork(
  path: string,
  entry: StorageEntry,
  which: "enter" | "exit",
  lexicon: PollingLexicon | undefined,
  issues: string[],
) {
  const step = storageStep(path, entry, which);
  if (!step) return undefined;
  const { node, written, attention, dur } = step;
  if (attention === "intermittent" && !lexicon) issues.push(...summaryIssues({ untimed: [], intermittent: [node] }));
  return { ...step, ...cookLoad(node, written, attention, dur, lexicon, issues) };
}

/**
 * A step's share of the cook and any checks. An intermittent step uses its own polling details or its
 * Technique's defaults. With a lexicon but missing or invalid polling details, reserve the whole cook and say so.
 */
function cookLoad(
  path: string,
  node: Pick<OpNode, "technique" | "time">,
  cls: "active" | "passive" | "intermittent",
  dur: number,
  lexicon: PollingLexicon | undefined,
  issues: string[],
): { readonly load: number; readonly poll?: Poll } {
  if (cls === "active") return { load: 100 };
  if (cls === "passive" || !lexicon || dur <= 0) return { load: 0 };
  const problems = attentionIssues(node.time);
  if (problems.length) {
    for (const problem of problems) issues.push(`${path}: ${problem}; taking all of the cook`);
    return { load: 100 };
  }
  const attention = node.time?.attention;
  const said = typeof attention === "object" ? attention : undefined;
  const fallback = lexicon.techniques.get(node.technique)?.polling;
  const count = said?.polls === undefined ? undefined : countOf(said.polls);
  const cost =
    said?.poll_cost !== undefined
      ? seconds(said.poll_cost)
      : fallback === undefined
        ? undefined
        : seconds(fallback.cost);
  const every =
    said?.poll_every !== undefined
      ? seconds(said.poll_every)
      : count !== undefined
        ? dur / count
        : fallback === undefined
          ? undefined
          : seconds(fallback.every);
  if (cost === undefined || every === undefined || every <= 0) {
    issues.push(
      `${path}: no polling defaults for ${lexicon.techniques.get(node.technique)?.slug ?? node.technique}; taking all of the cook`,
    );
    return { load: 100 };
  }
  return {
    load: Math.min(100, Math.ceil((100 * cost) / every)),
    poll: { cost, count: count ?? Math.max(1, Math.floor(dur / every)) },
  };
}

/** A count's middle, rounded, and at least 1 ("2-3" is 3). */
function countOf(text: string): number {
  const [term] = parseQuantity(text).terms;
  const base = term === undefined ? undefined : termToBase(term);
  if (base === undefined) return 1;
  const hi = base.hi === undefined ? base.lo : base.hi;
  return Math.max(1, Math.round((num(base.lo) + num(hi)) / 2));
}

/**
 * When each task with polls is checked, in seconds relative to serving: spread evenly inside the task, then moved
 * later while a check would overlap one already taken, so two never collide (unless that would run past its task).

 * @experimental
 */
export function pollTimes(
  placed: readonly (Placed & { readonly poll: Poll | undefined })[],
): Map<string, readonly number[]> {
  const checks = placed
    .flatMap((p) => {
      const { poll } = p;
      if (poll === undefined) return [];
      return Array.from({ length: poll.count }, (_, i) => ({
        path: p.path,
        at: p.start + Math.round(((i + 1) * (p.end - p.start)) / (poll.count + 1)),
        cost: poll.cost,
        end: p.end,
      }));
    })
    .sort((a, b) => a.at - b.at || cmpStr(a.path, b.path));
  const taken: { readonly start: number; readonly end: number }[] = placed
    .filter((p) => p.addition)
    .map((p) => ({ start: p.start, end: p.end }));
  const times = new Map<string, number[]>();
  for (const c of checks) {
    let at = c.at;
    let hit = taken.find((t) => t.start < at + c.cost && at < t.end);
    while (hit !== undefined) {
      at = hit.end;
      hit = taken.find((t) => t.start < at + c.cost && at < t.end);
    }
    if (at + c.cost > c.end) at = c.at;
    taken.push({ start: at, end: at + c.cost });
    times.set(c.path, [...(times.get(c.path) ?? []), at]);
  }
  return times;
}

const instance = (o: Op) => `${o.x.impl} ${o.x.path.slice(0, o.x.path.lastIndexOf("/") + 1)}`;

// These rules use fixed identities even without a lexicon or a kitchen.
const PREHEAT = "t-hj5jtmsvqtk";
const CLEAN = "t-eau45xswyu3";

// The recipe slot identifies the vessel even when no kitchen was selected.
const COOKING_VESSELS = new Set([
  "e-bxkwj7y9g3n", // pot
  "e-qumt9m96t3z", // stockpot
  "e-j7zyyd9rh85", // saucepan
  "e-sem42yq43at", // pan
  "e-h4stvxr3bjd", // frying-pan
  "e-c883zfu5hva", // saute-pan
  "e-jck88jxe2bc", // skillet
  "e-nxybegwmdan", // cast-iron-skillet
  "e-gxgurwxwa59", // wok
  "e-2r7bb2z85mw", // dutch-oven
  "e-hhxuntfwk9e", // cooker
  "e-zp2pxj6epyb", // pressure-cooker
  "e-ggynakq5trb", // slow-cooker
  "e-c8g2c5jat7p", // rice-cooker
]);

// Sharing equipment alone cannot tell us that the food is hot. Draining,
// transferring and cold prep break the inference even if the pot is reused.
const HOT_TECHNIQUES = new Set([
  "t-zj9nmb6x73s", // bake
  "t-pjfg7j47ncy", // baste
  "t-jdhjhf4jgwe", // blanch
  "t-4kgnm4g358z", // boil
  "t-k3qe7q43vxj", // braise
  "t-44s5kygyfdk", // brown
  "t-qxyrk5sw53s", // caramelize
  "t-xbm6ujr8g4n", // char
  "t-junp8hb793n", // confit
  "t-4sxv9kut8fe", // cook
  "t-zszg67bp56x", // deep-fry
  "t-w2wsgbe36aj", // deglaze
  "t-ebtsqfych55", // flambe
  "t-7ynady4wkgq", // fry
  "t-cnzxtr8jaha", // griddle
  "t-3xdygnumczg", // heat
  "t-c3ppf2m48jb", // melt
  "t-95vf5mqtq3p", // poach
  "t-gvx67j5cf85", // pressure-cook
  "t-ms2wjk7gscy", // reduce
  "t-987zqwpsfsv", // reheat
  "t-g329bg3fgeg", // render
  "t-ddbxxfx3se5", // roast
  "t-ddwt7gfbb3v", // saute
  "t-r2b7g4dpjxg", // scald
  "t-fcxk5u8cu4b", // sear
  "t-xaabh42arpj", // simmer
  "t-3x4qrdj4j42", // slow-cook
  "t-mypnfqvpfa2", // steam
  "t-rusam8542vn", // stew
  "t-9fevjy2ekmq", // stir-fry
  "t-k2tvm9936wm", // sweat
  "t-pvmdvrg4aeu", // toast
  "t-hd2jrdzqg7b", // warm
]);

/** Whether the cooking step and food draw share a vessel slot in one recipe instance. */
function sameCookingSlot(producer: Op, consumer: Op, lib: Library): boolean {
  const from = producer.x.node;
  const to = consumer.x.node;
  if (from.kind !== "op" || to.kind !== "op" || instance(producer) !== instance(consumer)) return false;

  const equipment = lib.implementations.get(producer.x.impl)?.equipment;
  if (!HOT_TECHNIQUES.has(from.technique)) return false;
  return (from.uses ?? []).some((slot) => {
    const spec = equipment?.[slot];
    return (
      spec !== undefined &&
      to.uses?.includes(slot) === true &&
      slotTypes(spec).length > 0 &&
      slotTypes(spec).every((type) => COOKING_VESSELS.has(type))
    );
  });
}

/** Seconds used for freshness and placement priority only.
 * @experimental
 */
export function freshnessMax(producer: Op, edge: Edge): number | undefined {
  return edge.hotPan && edge.imputed && !producer.stored && edge.max === AS_MADE_MAX ? HOT_PAN_FRESHNESS : edge.max;
}

/** @experimental */
export function buildOps(
  recipe: Expansion,
  lib: Library,
  opts: ScheduleOptions,
  stateful: StatefulLanes,
  issues: string[],
): BuiltOps {
  const serviceIssues: string[] = [];
  const { expansion: exp, counts } = inRounds(recipe, lib, opts.equipment, serviceIssues);
  const byPath = new Map(exp.nodes.map((n) => [n.path, n]));
  const ops = new Map<string, Op>();
  const pools = poolsOf(opts.equipment);
  const intermittent: string[] = [];
  const untimed: string[] = [];
  const raw = new Map<string, RawHeat[]>();
  const perItems = new Map<string, PerItem>();
  for (const x of exp.nodes) {
    if (x.node.kind !== "op") continue;
    const t = x.node.time;
    const known = !t ? opts.lexicon?.techniques.get(x.node.technique)?.attention : undefined;
    const cls = !t ? (known ?? "active") : typeof t.attention === "string" ? t.attention : t.attention.class;
    if (cls === "intermittent" && !opts.lexicon) intermittent.push(x.path);
    const { needs, heat } = opts.equipment
      ? needsOf(x, lib, opts.equipment, pools, stateful, issues, counts.get(x.path))
      : { needs: [], heat: [] };
    const { place, role, actor } = x.node;
    const people = opts.service?.people;
    const station = stationFor(x, lib, opts, serviceIssues);
    const assign = role || (place && (actor ?? "cook") === "cook" && people?.assigned.has(x.path));
    const person = assign ? personFor(x.path, people, role, serviceIssues) : undefined;
    const tethered = opts.stations?.tetheredTechniques.includes(x.node.technique) ? (true as const) : undefined;
    let r = t?.duration === undefined ? undefined : remainingDuration(x, t.duration, byPath, issues);
    // A preheat with no time takes its equipment type's.
    const lane = heat.find((h) => h.exclusive)?.lane;
    if (!r && lane) r = stateful.get(lane)!.preheat;
    if (!r) untimed.push(x.path);
    const dur = r?.typ ?? 0;
    const { load, poll } = cookLoad(x.path, x.node, cls, dur, opts.lexicon, issues);
    // A step that takes no time can't hold an oven at a temperature.
    if (dur > 0 && heat.length) raw.set(x.path, heat);
    const per =
      r !== undefined && t?.duration !== undefined ? perItemShape(x, t.duration, r.typ, load, byPath) : undefined;
    if (per) perItems.set(x.path, per);
    const rawFood =
      opts.stations !== undefined && washTime(opts.stations) > 0 && load > 0 && takesRaw(x, byPath, lib, opts.stations);
    ops.set(x.path, {
      x,
      dur,
      range: { min: r?.min ?? 0, max: r ? r.max : 0 },
      load,
      poll,
      ...(known !== undefined ? { defaulted: true as const } : {}),
      needs,
      heat: [],
      safe: leaveSafe(x, needs, heat, opts),
      enters: x.inputs.flatMap((e) => (e.interject ? [{ from: nodeOfRef(e.from), interject: e.interject }] : [])),
      preds: [],
      succs: [],
      control: [],
      station,
      ...(person ? { person } : {}),
      tethered,
      ...(rawFood ? { raw: true as const } : {}),
    });
  }
  // Control edges name ops (the graph checks it), wherever in the expansion they land.
  for (const op of ops.values()) {
    op.control = (op.x.control ?? []).flatMap((edge): Control[] => {
      const at = edge.type === "start-when" ? edge.from : edge.with;
      if (!ops.has(at)) return [];
      return edge.type === "start-when"
        ? [{ kind: edge.type, op: at, offset: edge.offset === undefined ? 0 : seconds(edge.offset) }]
        : [{ kind: edge.type, op: at, offset: 0 }];
    });
  }
  // Op predecessors through non-op nodes (shared-batch portions, pass-throughs).
  const opPreds = nearestOps(exp);
  // A preheat makes no food, so nothing limits how long its heat waits.
  const limit = (p: string): Limit => {
    const op = ops.get(p)!;
    return op.x.node.kind === "op" && op.x.node.technique === PREHEAT
      ? { max: undefined, imputed: false }
      : limitOf(storageFor(op.x, lib));
  };
  for (const op of ops.values()) {
    const technique = op.x.node.kind === "op" ? op.x.node.technique : undefined;
    const ahead = technique === PREHEAT ? undefined : aheadOf(storageFor(op.x, lib));
    if (ahead) op.ahead = ahead;
  }
  for (const op of ops.values()) {
    issues.push(...additionIssues(op.x.path, op.dur, op.enters));
    for (const p of new Set(sourcesOf(op.x).flatMap((f) => opPreds(f)))) {
      if (p === op.x.path) continue;
      // An after-only edge keeps the ordinary freshness allowance but draws no food from storage.
      const drawn = op.x.inputs.filter((e) => opPreds(nodeOfRef(e.from)).includes(p));
      const orderOnly = drawn.length === 0;
      const l = limit(p);
      // The food is needed only when it enters if every way the step draws on this producer interjects.
      const enters =
        drawn.length && drawn.every(interjects) && !op.x.after.some((a) => opPreds(a).includes(p))
          ? drawn.filter(interjects).map((e) => ({ from: nodeOfRef(e.from), interject: e.interject }))
          : undefined;
      const requires = [...new Set(drawn.flatMap((e) => (e.requires ? statesOf(e.requires) : [])))].sort(cmpStr);
      const hotPan = l.imputed && l.max === AS_MADE_MAX && drawn.length > 0 && sameCookingSlot(must(ops, p), op, lib);
      const edge = (to: string): Edge => ({
        op: to,
        max: l.max,
        ...(l.imputed ? { imputed: true } : {}),
        ...(orderOnly ? { orderOnly: true } : {}),
        ...(hotPan ? { hotPan: true } : {}),
        ...(enters ? { enters } : {}),
        ...(requires.length ? { requires } : {}),
      });
      op.preds.push(edge(p));
      ops.get(p)!.succs.push(edge(op.x.path));
    }
  }
  bridgeHeat(ops, raw, stateful, limit);
  for (const port of Object.keys(opts.serveBy ?? {}).sort(cmpStr))
    if (!Object.prototype.hasOwnProperty.call(exp.outputs, port)) issues.push(`serve-by: no output "${port}"`);
  const outputTimes = new Map<string, number>();
  for (const [port, out] of Object.entries(exp.outputs)) {
    const asked = opts.serveBy?.[port];
    let at = 0;
    if (asked !== undefined) {
      if (asked > 0) issues.push(`serve-by: "${port}" is after the deadline`);
      else at = asked;
    }
    for (const p of opPreds(nodeOfRef(out))) {
      const previous = outputTimes.get(p);
      if (previous === undefined || at < previous) outputTimes.set(p, at);
    }
  }
  for (const [p, at] of outputTimes) ops.get(p)!.deadline = { ...limit(p), at };
  applyPipelines(ops, perItems, outputTimes, pools, opPreds);
  return { ops, pools, untimed, intermittent, serviceIssues };
}

/**
 * Ties each recipe's own preheats to its steps on the same equipment ("the oven state comes from the
 * preheat's effects"). Within one sub-recipe instance: a step that names no state takes the one its
 * preheats set, if they agree (else "on"); a preheat to a state comes before the steps that need it,
 * unless they come before it; and a run starting with such a step keeps room for that preheat.
 */
function bridgeHeat(
  ops: Map<string, Op>,
  raw: ReadonlyMap<string, readonly RawHeat[]>,
  stateful: StatefulLanes,
  limit: (p: string) => Limit,
) {
  const preheats = [...raw].filter(([, hs]) => hs.some((h) => h.exclusive)).map(([p]) => ops.get(p)!);
  const setsTo = (o: Op, lane: string) =>
    (raw.get(o.x.path) ?? []).filter((h) => h.exclusive && h.lane === lane).map((h) => h.state!);
  const reaches = (from: string, to: string) => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const p = stack.pop()!;
      if (p === to) return true;
      if (!seen.has(p)) {
        seen.add(p);
        stack.push(...ops.get(p)!.succs.map((s) => s.op));
      }
    }
    return false;
  };
  for (const [path, hs] of raw) {
    const op = ops.get(path)!;
    const mine = preheats.filter((t) => t !== op && instance(t) === instance(op));
    op.heat = hs.map((h) => {
      const named = new Set(mine.flatMap((t) => setsTo(t, h.lane)));
      const state = h.state ?? (named.size === 1 ? [...named][0]! : "on");
      let lead = stateful.get(h.lane)!.preheat.typ;
      if (!h.sets) {
        for (const t of mine.filter((t) => setsTo(t, h.lane).includes(state))) {
          if (!op.preds.some((e) => e.op === t.x.path) && !reaches(path, t.x.path)) {
            const { max, imputed } = limit(t.x.path);
            op.preds.push({ op: t.x.path, max, ...(imputed ? { imputed } : {}) });
            t.succs.push({ op: path, max, ...(imputed ? { imputed } : {}) });
          }
          if (op.preds.some((e) => e.op === t.x.path)) lead = Math.max(lead, t.dur);
        }
      }
      return { ...h, state, lead };
    });
  }
}

/**
 * The inferred cleaning steps (#348, Proposed in domain-model "Equipment state > Cleaning"): ops the scheduler adds
 * before placement, so the cook's load and the equipment account for them. When a recipe slot of a type with a `clean`
 * time needs an item that an earlier slot used (every never-used item is taken), a `clean@<type>` op sits between
 * the two slots, unless the later one draws residue or continues an explicit hold on the only item. Off without a kitchen.

 * @experimental
 */
export function addCleanings(
  base: ReadonlyMap<string, Op>,
  opts: ScheduleOptions,
  stateful: StatefulLanes,
): Map<string, Op> {
  const ops = new Map([...base].map(([p, o]): [string, Op] => [p, { ...o, preds: [...o.preds], succs: [...o.succs] }]));
  const equipment = opts.equipment;
  if (!equipment) return ops;
  const rank = new Map<string, number>();
  const rankOf = (p: string): number => {
    const known = rank.get(p);
    if (known !== undefined) return known;
    rank.set(p, 0);
    const r = 1 + Math.max(-1, ...must(ops, p).preds.map((e) => rankOf(e.op)));
    rank.set(p, r);
    return r;
  };
  // Ops tied by a control edge start or end together: ordering them apart could make a cycle.
  const tied = new Map<string, string[]>();
  for (const [p, op] of ops)
    for (const c of op.control) {
      tied.set(p, [...(tied.get(p) ?? []), c.op]);
      tied.set(c.op, [...(tied.get(c.op) ?? []), p]);
    }
  // Ops joined by no-wait edges stay together, so a cleaning can't come between them.
  const together = new Map<string, number>();
  for (const p of ops.keys()) {
    if (together.has(p)) continue;
    const stack = [p];
    together.set(p, together.size);
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      const o = must(ops, next);
      for (const e of [...o.succs, ...o.preds])
        if (e.max === 0 && !together.has(e.op)) {
          together.set(e.op, must(together, p));
          stack.push(e.op);
        }
    }
  }
  const members = new Map<number, string[]>();
  for (const [p, id] of together) members.set(id, [...(members.get(id) ?? []), p]);
  const joined = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
    const ids = new Set([...a].map((p) => together.get(p)));
    return [...b].some((p) => ids.has(together.get(p)));
  };
  const reaches = (from: ReadonlySet<string>, to: ReadonlySet<string>) => {
    const seen = new Set<string>();
    const stack = [...from];
    for (let p = stack.pop(); p !== undefined; p = stack.pop()) {
      if (to.has(p)) return true;
      if (!seen.has(p)) {
        seen.add(p);
        stack.push(
          ...must(ops, p).succs.map((e) => e.op),
          ...(tied.get(p) ?? []),
          ...(members.get(together.get(p) ?? -1) ?? []),
        );
      }
    }
    return false;
  };
  const lanes = [...new Set(equipment.kitchen.items.map((i) => i.type))].sort(cmpStr);
  for (const lane of lanes) {
    const type = equipment.registry.types.get(lane);
    const time = type === undefined || type.consumable || type.clean === undefined ? undefined : span(type.clean);
    if (time === undefined || stateful.has(lane)) continue;
    const total = equipment.kitchen.items.reduce((n, i) => (i.type === lane ? n + i.count : n), 0);
    const slots = new Map<string, { units: number; paths: Set<string>; at: number }>();
    for (const [path, op] of [...ops]) {
      for (const w of op.needs) {
        if (w.lanes[0] !== lane) continue;
        const s = slots.get(w.slot) ?? { units: w.units, paths: new Set<string>(), at: Infinity };
        s.paths.add(path);
        s.at = Math.min(s.at, rankOf(path));
        slots.set(w.slot, s);
      }
    }
    const order = [...slots].sort(([a, x], [b, y]) => x.at - y.at || cmpStr(a, b));
    let fresh = total;
    const used: { paths: ReadonlySet<string>; units: number }[] = [];
    let n = 0;
    for (const [, s] of order) {
      let need = s.units;
      const take = Math.min(need, fresh);
      fresh -= take;
      need -= take;
      const dirty: ReadonlySet<string>[] = [];
      for (const u of used) {
        if (need <= 0) break;
        if (u.units <= 0) continue;
        const got = Math.min(need, u.units);
        u.units -= got;
        need -= got;
        const drawsResidue = [...s.paths].some((p) =>
          must(ops, p).x.inputs.some((e) => residueOf(ops, e.from) && u.paths.has(nodeOfRef(e.from))),
        );
        const held =
          total === 1 &&
          s.units === 1 &&
          [...(opts.items?.values() ?? [])].some(
            ({ type, uses }) =>
              type === lane &&
              [...u.paths].some((path) => {
                const next = uses.get(path)?.holdUntil;
                return next !== undefined && uses.has(next) && s.paths.has(next);
              }),
          );
        // Only where the recipe already puts the earlier slot first: choosing an order for two independent slots would
        // fix one the placer should find (the oven's states, the fixtures' windows).
        if (
          !held &&
          !drawsResidue &&
          !joined(s.paths, u.paths) &&
          reaches(u.paths, s.paths) &&
          !reaches(s.paths, u.paths)
        )
          dirty.push(u.paths);
      }
      used.push({ paths: s.paths, units: s.units });
      if (!dirty.length) continue;
      const before = new Set(dirty.flatMap((d) => [...d]));
      const path = `clean@${lane}${++n > 1 ? `#${n}` : ""}`;
      const node: OpNode = {
        id: `clean-${lane}`,
        kind: "op",
        technique: CLEAN,
        text: `Wash the ${type?.slug ?? lane}.`,
      };
      const x: XNode = { path, impl: "", node, factor: ONE, state: {}, inputs: [], after: [] };
      const first = [...s.paths].filter((p) => !must(ops, p).preds.some((e) => s.paths.has(e.op)));
      const last = [...before].filter((p) => !must(ops, p).succs.some((e) => before.has(e.op)));
      const clean: Op = {
        x,
        dur: time.typ,
        range: { min: time.min, max: time.max },
        load: 100,
        poll: undefined,
        needs: [{ slot: path, lanes: [lane], units: 1 }],
        heat: [],
        safe: false,
        enters: [],
        preds: last.map((p) => ({ op: p, max: undefined })),
        succs: first.map((p) => ({ op: p, max: undefined })),
        control: [],
        cleaning: true,
      };
      linkCleaning(ops, clean);
    }
  }
  return ops;
}

/** Link the cleaning to both uses of the item in a placement or a replay.
 * @experimental
 */
export function linkCleaning(ops: Map<string, Op>, clean: Op) {
  const path = clean.x.path;
  ops.set(path, clean);
  for (const prior of clean.preds) must(ops, prior.op).succs.push({ op: path, max: undefined });
  for (const next of clean.succs) must(ops, next.op).preds.push({ op: path, max: undefined });
}

/** Whether an input ref names an output port that leaves its residue in a vessel ("pour_off.residue"). */
function residueOf(ops: ReadonlyMap<string, Op>, ref: string): boolean {
  const node = ops.get(nodeOfRef(ref))?.x.node;
  const port = ref.slice(ref.indexOf(".") + 1);
  const out = node?.kind === "op" && ref.includes(".") ? node.out?.[port] : undefined;
  return typeof out === "object" && "vessel" in out;
}

/**
 * A step's duration, less the time already spent reaching `x.reached` (domain model › Shared batches): a split batch's
 * continuing step counts only the higher state's time minus the lower's, for its own amount, never below zero.
 */
function remainingDuration(x: XNode, d: string | Record<string, string>, byPath: Map<string, XNode>, issues: string[]) {
  const whole = durationOf(x, d, byPath, issues);
  const by = typeof d === "string" ? undefined : d["by"];
  const prior = by === undefined ? undefined : x.reached?.[by];
  // A table with no row for the lower state says nothing about the time already spent.
  if (!whole || typeof d === "string" || by === undefined || prior === undefined || d[prior] === undefined)
    return whole;
  const done = durationOf({ ...x, state: { ...x.state, [by]: prior } }, d, byPath, issues);
  if (!done) return whole;
  const typ = Math.max(0, whole.typ - done.typ);
  return {
    min: Math.min(typ, Math.max(0, whole.min - done.min)),
    typ,
    max: whole.max === undefined || done.max === undefined ? undefined : Math.max(typ, whole.max - done.max),
  };
}

/** Seconds: typical (the middle of a range), min, and max (undefined when open-ended). */
function durationOf(x: XNode, d: string | Record<string, string>, byPath: Map<string, XNode>, issues: string[]) {
  if (typeof d === "string") return span(d);
  const by = d["by"];
  let text: string | undefined = d["batch"];
  if (by !== undefined) {
    const keys = Object.keys(d).filter((k) => k !== "by" && k !== "per" && k !== "batch" && k !== "overhead");
    const pick = x.state[by];
    text = pick !== undefined ? d[pick] : undefined;
    if (text === undefined) {
      issues.push(`${x.path}: no duration for ${by}=${pick ?? "(unset)"}; using ${keys[0]}`);
      text = d[keys[0]!];
    }
  }
  const base = text === undefined ? undefined : span(text);
  const per = d["per"];
  if (!base || per === undefined) return base;
  const amount = amountIn(x, parseQuantity(per), byPath);
  if (amount === undefined) {
    issues.push(`${x.path}: no input to measure against ${per}; using one unit's time`);
    return base;
  }
  // Batched ("per" capacity with a "batch" time): whole batches, each with any "overhead" (unloading, reheating
  // the pan). Linear ("per" amount): proportional. Pipelining is applied after the ops are built.
  const batched = d["batch"] !== undefined;
  const k = batched ? Math.max(1, Math.ceil(amount - 1e-9)) : amount;
  const extra = (batched && d["overhead"] !== undefined && span(d["overhead"])) || { min: 0, typ: 0, max: 0 };
  return {
    min: Math.round((base.min + extra.min) * k),
    typ: Math.round((base.typ + extra.typ) * k),
    max: base.max === undefined || extra.max === undefined ? undefined : Math.round((base.max + extra.max) * k),
  };
}

/** The middle of a single-term quantity, in its measure's base unit. */
function mid(q: Quantity | "remainder" | undefined): { readonly key: string; readonly v: number } | undefined {
  const [term, ...rest] = q === undefined || q === "remainder" ? [] : q.terms;
  const b = term && !rest.length ? termToBase(term) : undefined;
  return b && { key: b.key, v: (num(b.lo) + num(b.hi ?? b.lo)) / 2 };
}

/**
 * How much an input draws, measured in `key`: its own amount, else its source's; else the declared yield
 * of the port it draws, or of the port that an earlier step's first input draws ("sear the salted cubes"
 * measures the trimmed cubes). Raw amounts further back don't count: they may be the pan's oil.
 */
function drawnAmount(e: XNode["inputs"][number], key: string, byPath: Map<string, XNode>): number | undefined {
  const source = byPath.get(nodeOfRef(e.from));
  const own = mid(e.qty !== undefined && e.qty !== "remainder" ? e.qty : source?.qty);
  if (own?.key === key) return own.v;
  // An edge's own amount in another measure is a share nobody can convert here.
  return e.qty === undefined || e.qty === "remainder" ? yieldOf(e.from, key, byPath) : undefined;
}

/** The declared yield behind a reference to a step, in `key`, scaled as the step is. */
function yieldOf(ref: string, key: string, byPath: Map<string, XNode>): number | undefined {
  const step = byPath.get(nodeOfRef(ref));
  if (step?.node.kind !== "op") return undefined;
  const port = ref.slice(step.path.length + 1);
  if (port) {
    const declared = step.node.out?.[port]?.["qty"];
    const m = typeof declared === "string" && isCanonicalQuantity(declared) ? mid(parseQuantity(declared)) : undefined;
    return m?.key === key ? m.v * num(step.factor) : undefined;
  }
  const [main] = step.inputs;
  return main && (main.qty === undefined || main.qty === "remainder") ? yieldOf(main.from, key, byPath) : undefined;
}

/** How many `per` the op's first comparable input amounts to (middles of ranges). */
function amountIn(x: XNode, per: Quantity, byPath: Map<string, XNode>): number | undefined {
  const unit = mid(per);
  if (!unit || unit.v === 0) return undefined;
  for (const e of x.inputs) {
    const v = drawnAmount(e, unit.key, byPath);
    if (v !== undefined) return v / unit.v;
  }
  return undefined;
}

/** A per-item step's timing: its count, food time per item, and hands time per item. */
interface PerItem {
  readonly n: number;
  readonly food: number;
  readonly hands: number;
}

/**
 * A step's per-item timing when its duration is a batched one whose `per` is one named unit, with no overhead;
 * `total` is its whole duration and `load` its attention share.
 */
function perItemShape(
  x: XNode,
  duration: string | Readonly<Record<string, string>>,
  total: number,
  load: number,
  byPath: Map<string, XNode>,
): PerItem | undefined {
  if (typeof duration === "string") return undefined;
  const perText = duration["per"];
  if (perText === undefined || duration["batch"] === undefined || duration["overhead"] !== undefined) return undefined;
  const per = parseQuantity(perText);
  const [term, extra] = per.terms;
  if (
    term === undefined ||
    extra !== undefined ||
    term.approx ||
    term.bound !== undefined ||
    term.hi !== undefined ||
    term.unit === undefined ||
    !isNamedUnit(term.unit) ||
    !eq(term.lo, ONE)
  )
    return undefined;
  const amount = amountIn(x, per, byPath);
  if (amount === undefined) return undefined;
  const n = Math.ceil(amount - 1e-9);
  if (n < 2) return undefined;
  const food = total / n;
  return { n, food, hands: Math.round((food * load) / 100) };
}

/**
 * Overlaps each eligible pair of per-item steps, A feeding B: their durations, loads, ranges and the edge's lag
 * take the pipeline's cycle. Mutates the ops in place.
 */
function applyPipelines(
  ops: Map<string, Op>,
  perItems: ReadonlyMap<string, PerItem>,
  outputTimes: ReadonlyMap<string, number>,
  pools: Pools,
  opPreds: (path: string) => readonly string[],
): void {
  const dataSources = new Map<string, Set<string>>();
  for (const op of ops.values())
    dataSources.set(op.x.path, new Set(op.x.inputs.flatMap((e) => opPreds(nodeOfRef(e.from)))));
  const dataSuccs = new Map<string, Set<string>>();
  for (const [path, sources] of dataSources)
    for (const source of sources) {
      const set = dataSuccs.get(source) ?? new Set<string>();
      set.add(path);
      dataSuccs.set(source, set);
    }
  const controlled = new Set<string>();
  for (const op of ops.values())
    for (const edge of op.control) {
      controlled.add(op.x.path);
      controlled.add(edge.op);
    }
  for (const aPath of [...ops.keys()].sort(cmpStr)) {
    const a = must(ops, aPath);
    const pa = perItems.get(aPath);
    if (!pa || controlled.has(aPath) || a.tethered === true || a.enters.length) continue;
    if (outputTimes.has(aPath) || a.succs.length !== 1) continue;
    const succ = a.succs[0];
    if (succ === undefined) continue;
    const bPath = succ.op;
    const b = ops.get(bPath);
    const pb = perItems.get(bPath);
    if (!b || !pb || pb.n !== pa.n) continue;
    if (controlled.has(bPath) || b.tethered === true || b.enters.length) continue;
    const sources = dataSources.get(bPath);
    if (!sources || sources.size !== 1 || !sources.has(aPath)) continue;
    const before = dataSources.get(aPath);
    const after = dataSuccs.get(bPath);
    if ([...(before ?? [])].some((p) => perItems.has(p)) || [...(after ?? [])].some((p) => perItems.has(p))) continue;
    let cycle = Math.max(pa.food, pb.food, pa.hands + pb.hands);
    if (cycle <= 0) continue;
    const loads = () => [Math.ceil((100 * pa.hands) / cycle), Math.ceil((100 * pb.hands) / cycle)] as const;
    let [loadA, loadB] = loads();
    while (loadA + loadB > 100) {
      cycle += 1;
      [loadA, loadB] = loads();
    }
    const lag = (pa.n - 1) * cycle;
    const slots = new Set(a.needs.map((n) => n.slot));
    if (b.needs.some((n) => slots.has(n.slot))) continue;
    if (bindNeeds([], 0, lag, [...a.needs, ...b.needs], pools) === undefined) continue;
    const durA = lag + pa.food;
    const durB = lag + pb.food;
    a.dur = durA;
    a.range = { min: durA, max: durA };
    a.load = loadA;
    b.dur = durB;
    b.range = { min: durB, max: durB };
    b.load = loadB;
    a.succs[0] = { ...succ, pipelined: lag };
    const predIndex = b.preds.findIndex((e) => e.op === aPath);
    const pred = b.preds[predIndex];
    if (pred !== undefined) b.preds[predIndex] = { ...pred, pipelined: lag };
  }
}

function poolsOf(equipment: ScheduleOptions["equipment"]): Pools {
  const capacity = new Map<string, number>();
  const vessels = new Set<string>();
  for (const item of equipment?.kitchen.items ?? []) {
    const units = item.holds === "unlimited" ? Infinity : item.count * item.holds;
    capacity.set(item.type, (capacity.get(item.type) ?? 0) + units);
    if (equipment?.registry.types.get(item.type)?.vessel) vessels.add(item.type);
  }
  return { capacity, vessels };
}

/** The kitchen's stateful lanes: types with a preheat time, one entry per item.
 * @experimental
 */
export function statefulLanes(opts: ScheduleOptions): StatefulLanes {
  const lanes = new Map<string, Stateful>();
  if (!opts.equipment) return lanes;
  for (const item of opts.equipment.kitchen.items) {
    const preheat = opts.equipment.registry.types.get(item.type)?.preheat;
    const p = preheat === undefined ? undefined : span(preheat);
    if (!p) continue;
    const prev = lanes.get(item.type);
    const holds = item.holds === "unlimited" ? Infinity : item.holds;
    lanes.set(item.type, {
      items: [...(prev?.items ?? []), ...Array.from({ length: item.count }, () => holds)],
      preheat: prev?.preheat ?? p,
    });
  }
  return lanes;
}

function needsOf(
  x: XNode,
  lib: Library,
  equipment: NonNullable<ScheduleOptions["equipment"]>,
  pools: Pools,
  stateful: StatefulLanes,
  issues: string[],
  roundCount: number | undefined,
): { needs: Want[]; heat: RawHeat[] } {
  if (x.node.kind !== "op") return { needs: [], heat: [] };
  const node = x.node;
  const reg = equipment.registry;
  const attended = (type: string) => equipment.kitchen.items.some((i) => i.type === type && !i.unattended);
  const impl = lib.implementations.get(x.impl);
  const prefix = x.path.slice(0, x.path.lastIndexOf("/") + 1);
  const hot = new Map<string, { n: number; slots: string[] }>();
  const pooled = new Map<string, { lanes: readonly string[]; slots: [string, number][] }>();
  for (const slot of node.uses ?? []) {
    const spec = impl?.equipment?.[slot];
    if (!impl || !spec) continue;
    const types = slotTypes(spec).filter((t) => reg.types.has(t));
    if (!types.length || types.every((t) => reg.types.get(t)!.consumable)) continue;
    const serving = [...pools.capacity.keys()].filter((have) => types.some((t) => canServe(reg, have, t)));
    const [first] = serving;
    if (first === undefined) {
      issues.push(`${prefix}${slot}: the kitchen has no ${types.map((t) => reg.types.get(t)?.slug ?? t).join(" or ")}`);
      continue;
    }
    const count = slot === x.rounds?.slot && roundCount !== undefined ? roundCount : slotCount(spec["count"], impl, x);
    if (stateful.has(first)) {
      const u = hot.get(first) ?? { n: 0, slots: [] };
      hot.set(first, { n: u.n + count, slots: [...u.slots, slot] });
      continue;
    }
    // A slot first served by a type that is safe to leave is never moved onto one that isn't.
    const lanes = serving.filter((l) => !stateful.has(l) && (attended(first) || !attended(l)));
    const key = lanes.join(" ");
    const slots = pooled.get(key)?.slots ?? [];
    pooled.set(key, { lanes, slots: [...slots, [prefix + slot, count]] });
  }
  const needs: Want[] = [];
  const heat: RawHeat[] = [];
  for (const { lanes, slots } of pooled.values()) {
    const capacity = lanes.reduce((s, l) => s + must(pools.capacity, l), 0);
    const n = slots.reduce((s, [, count]) => s + count, 0);
    if (n > capacity)
      issues.push(
        shortage(
          slots.map(([s]) => s).join(", "),
          n,
          lanes.map((l) => reg.types.get(l)?.slug ?? l).join(" or "),
          capacity,
        ),
      );
    let left = capacity;
    for (const [slot, count] of slots) {
      const units = Math.min(count, left);
      left -= units;
      needs.push({ slot, lanes, units });
    }
  }
  for (const [lane, { n, slots }] of hot) {
    const holds = Math.max(...stateful.get(lane)!.items);
    if (n > holds)
      issues.push(
        `${slots.map((sl) => prefix + sl).join(", ")}: needs ${n} places in one ${reg.types.get(lane)?.slug ?? lane}, which holds ${holds}`,
      );
    const sets = slots.map((sl) => node.effects?.[sl]).find((v) => v !== undefined);
    const state = sets ?? slots.map((sl) => node.settings?.[sl]).find((v) => v !== undefined);
    heat.push({
      lane,
      state,
      sets: sets !== undefined,
      exclusive: sets !== undefined && node.technique === PREHEAT,
      units: Math.min(n, holds),
    });
  }
  return { needs, heat };
}

/** The most units of `lane` taken at any moment of [start, end). */
function peak(placed: readonly Placed[], lane: string, start: number, end: number): number {
  if (end <= start) return 0;
  const over = placed.filter((x) => x.start < end && x.end > start && x.end > x.start);
  const units = (x: Placed) => x.needs.filter((n) => n.lane === lane).reduce((a, n) => a + n.units, 0);
  return Math.max(
    0,
    ...[start, ...over.map((x) => x.start).filter((s) => s > start)].map((t) =>
      over.filter((x) => x.start <= t && x.end > t).reduce((s, x) => s + units(x), 0),
    ),
  );
}

/** `bindNeeds()` for a task that is placed whether or not it fits.
 * @experimental
 */
export const overbooked = (
  placed: readonly Placed[],
  start: number,
  end: number,
  wants: readonly Want[],
  pools: Pools,
): Need[] => bindNeeds(placed, start, end, wants, pools, new Map(), new Set(), true) ?? [];

/**
 * Binds each want to kitchen types with room during [start, end), trying `prefer`'s type for its slot first and
 * the types in `avoid` last.
 * Undefined when one doesn't fit, unless `force`, which overbooks the preferred type.

 * @experimental
 */
export function bindNeeds(
  placed: readonly Placed[],
  start: number,
  end: number,
  wants: readonly Want[],
  pools: Pools,
  prefer: ReadonlyMap<string, string> = new Map(),
  avoid: ReadonlySet<string> = new Set(),
  force = false,
): Need[] | undefined {
  const bound = new Map<string, { units: number; slots: Map<string, number> }>();
  const take = (lane: string, slot: string, units: number) => {
    const b = bound.get(lane) ?? { units: 0, slots: new Map<string, number>() };
    b.slots.set(slot, units);
    bound.set(lane, { units: b.units + units, slots: b.slots });
  };
  // The least flexible slots choose first.
  for (const want of [...wants].sort((a, b) => a.lanes.length - b.lanes.length)) {
    const mine = prefer.get(want.slot);
    const rank = (lane: string) => (lane === mine ? 0 : avoid.has(lane) ? 2 : 1);
    const lanes = [...want.lanes].sort((a, b) => rank(a) - rank(b));
    let left = want.units;
    for (const lane of lanes) {
      const used = end <= start ? 0 : peak(placed, lane, start, end) + (bound.get(lane)?.units ?? 0);
      const units = Math.min(left, must(pools.capacity, lane) - used);
      if (units <= 0) continue;
      take(lane, want.slot, units);
      left -= units;
    }
    if (left > 0) {
      if (!force) return undefined;
      for (const lane of lanes.slice(0, 1)) take(lane, want.slot, left);
    }
  }
  return [...bound].map(([lane, { units, slots }]) => ({
    lane,
    capacity: must(pools.capacity, lane),
    units,
    ...(pools.vessels.has(lane) ? { vessels: slots } : {}),
  }));
}

/**
 * Whether a cook may leave the step: every kitchen type it uses is unattended-safe, and its Technique isn't marked
 * never unattended. Without a kitchen, equipment constrains nothing, so the Technique alone decides.
 */
function leaveSafe(x: XNode, needs: readonly Want[], heat: readonly RawHeat[], opts: ScheduleOptions): boolean {
  const kitchen = opts.equipment?.kitchen;
  const technique = x.node.kind === "op" ? opts.lexicon?.techniques.get(x.node.technique) : undefined;
  if (technique?.never_unattended === true) return false;
  if (kitchen === undefined) return true;
  for (const lane of new Set([...needs.flatMap((n) => n.lanes.slice(0, 1)), ...heat.map((h) => h.lane)]))
    if (kitchen.items.some((item) => item.type === lane && !item.unattended)) return false;
  return true;
}

function slotCount(count: unknown, impl: Implementation, x: XNode): number {
  if (typeof count !== "string") return 1;
  const per = parsePer(count);
  if (!per) return Math.max(1, Math.ceil(num(parseQuantity(count).terms[0]!.lo)));
  const param = Object.values(impl.params).find(
    (p) => p.kind !== "state" && parseQuantity(p.default).terms[0]?.unit === per.per,
  );
  const value = param ? num(parseQuantity(param.default).terms[0]!.lo) * num(x.factor) : 1;
  return Math.max(1, Math.ceil(num(per.count) * value - 1e-9));
}

/** The producer's storage: its own, else its Implementation output's, else the Product's.
 * @experimental
 */
export function storageFor(p: XNode, lib: Library): readonly StorageEntry[] | undefined {
  if (p.node.kind === "op" && p.node.storage) return p.node.storage;
  const impl = lib.implementations.get(p.impl);
  // Split batches have distinct task paths (high@soft, high) but share the authored output op.
  const port = impl && Object.entries(impl.outputs).find(([, o]) => nodeOfRef(o.from) === p.node.id)?.[0];
  if (!impl || !port) return undefined;
  const product = impl.produces.find((x) => x.port === port)?.product;
  return impl.outputs[port]!.storage ?? (product ? madeStorage(storageOf(lib, product)) : undefined);
}

/** Longest chain of typical durations before each op starts.
 * @experimental
 */
export function heads(ops: Map<string, Op>): Map<string, number> {
  const memo = new Map<string, number>();
  const visit = (p: string): number => {
    const known = memo.get(p);
    if (known !== undefined) return known;
    memo.set(p, 0);
    const me = must(ops, p);
    const v = Math.max(0, ...me.preds.map((q) => visit(q.op) + must(ops, q.op).dur - lagOf(q, me, me.dur).first));
    memo.set(p, v);
    return v;
  };
  for (const p of ops.keys()) visit(p);
  return memo;
}

/** @experimental */
export interface CriticalPath {
  /** Typical seconds along the longest chain of steps; a step with no duration counts 0. */
  readonly seconds: number;
  /** Steps on the longest chain, counting each step as one. */
  readonly steps: number;
  /** Steps in the expansion with no duration. */
  readonly untimed: number;
}

/**
 * The longest chain of steps through an expansion, ignoring the cook and the equipment: in typical seconds and in steps.
 * What the timeline would warn about for a step (a fallback duration) is pushed to `issues`; its summaries aren't,
 * since `untimed` counts the steps with no time and attention belongs to the cook.
 * @experimental
 */
export function criticalPath(exp: Expansion, lib: Library, issues: string[] = []): CriticalPath {
  const { ops, untimed } = buildOps(exp, lib, {}, statefulLanes({}), issues);
  const head = heads(ops);
  let seconds = 0;
  for (const [p, op] of ops) seconds = Math.max(seconds, (head.get(p) ?? 0) + op.dur);
  // The longest chain of ops through data and `after` predecessors, counting each as one.
  const memo = new Map<string, number>();
  const chain = (p: string): number => {
    const known = memo.get(p);
    if (known !== undefined) return known;
    memo.set(p, 1);
    const before = Math.max(0, ...(ops.get(p)?.preds ?? []).map((e) => chain(e.op)));
    memo.set(p, before + 1);
    return before + 1;
  };
  let steps = 0;
  for (const p of ops.keys()) steps = Math.max(steps, chain(p));
  return { seconds, steps, untimed: untimed.length };
}
