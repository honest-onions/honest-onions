import { equipmentLabel, type Expansion, roundInstructions } from "../core/index.ts";
import { fmt, setting } from "./fmt.ts";
import type { Task, Timeline } from "./index.ts";

/**
 * Clock text for a time relative to the deadline: "13:05", or "21:30 (1 day before)".
 * @experimental
 */
export function clock(t: number, serveBy: number): string {
  const abs = serveBy * 60 + t;
  const total = Math.round(abs / 60);
  const day = Math.floor(total / 1440);
  const m = total - day * 1440;
  const hhmm = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return day < 0 ? `${hhmm} (${-day} day${day < -1 ? "s" : ""} before)` : hhmm;
}

function inferredAction(node: string): string {
  if (node.startsWith("clean@")) return "clean";
  if (node.startsWith("move@")) return "move";
  if (node.startsWith("wash@")) return "wash";
  if (node.endsWith(":enter")) return "enter storage";
  if (node.endsWith(":exit")) return "exit storage";
  return "preheat";
}

/**
 * A text timeline with the first timed hands-on work and any earlier start, followed by
 * steps, cook load, busy times by lane and goals. `serveBy` is minutes after midnight.
 * @experimental
 */
export function renderTimeline(
  tl: Timeline,
  exp: Expansion,
  serveBy: number,
  labels?: ReadonlyMap<string, string>,
): string {
  const show = (name: string) => equipmentLabel(name, labels);
  const nodes = new Map(exp.nodes.map((n) => [n.path, n]));
  const rounds = roundInstructions(exp, tl.tasks);
  const label = (t: Task) => {
    if (t.inferred) return `${show(t.node)} (${inferredAction(t.node)}; inferred)`;
    const round = rounds.get(t.node);
    const n = (round?.source ?? nodes.get(t.node))?.node;
    const step = n?.kind === "op" ? `${t.node} (${labels?.get(n.technique) ?? n.text})` : t.node;
    return round ? `${step}  ${round.label}` : step;
  };
  const lanesOf = (t: Task) =>
    t.resources
      .filter((r) => r !== "cook")
      .map((r) => (t.settings?.[r] !== undefined ? `${show(r)} @ ${setting(t.settings[r])}` : show(r)));
  let firstStep = Infinity;
  let firstHandsOn = Infinity;
  let hasZeroDuration = false;
  for (const t of tl.tasks) {
    firstStep = Math.min(firstStep, t.start);
    if (t.end === t.start) hasZeroDuration = true;
    if (t.load > 0 && t.end > t.start) firstHandsOn = Math.min(firstHandsOn, t.start);
    for (const a of t.additions ?? []) if (a.cost > 0) firstHandsOn = Math.min(firstHandsOn, a.at);
  }
  const when = (time: number) => `${clock(time, serveBy)}, ${fmt(-time)} before`;
  const earlier = firstStep < firstHandsOn && firstStep < 0;
  const qualifier = earlier || hasZeroDuration ? " (first timed hands-on work)" : "";
  const start = firstHandsOn === Infinity ? "no timed hands-on work" : `start by ${when(firstHandsOn)}${qualifier}`;
  const L = [`schedule (${tl.mode === "jit" ? "just in time" : "relaxed"}): serve by ${clock(0, serveBy)}; ${start}`];
  if (earlier) L.push(`  First scheduled step at ${when(firstStep)}.`);
  if (hasZeroDuration) L.push("  Allow time for steps shown as 0 s.");
  L.push("");
  for (const t of tl.tasks) {
    const node = nodes.get(t.node)?.node;
    const assigned = t.assignment?.unavailable ? `${t.assignment.person} (unavailable)` : t.assignment?.person;
    const person = assigned ?? (node?.kind === "op" && node.role ? "unassigned" : "cook");
    const who = t.load === 100 ? person : t.load > 0 ? `${person} ${t.load}%` : (assigned ?? "");
    const where = t.assignment?.station ? ` at ${t.assignment.station}` : "";
    const keep = t.imputedKeep !== undefined ? `  (keeps ≤ ${fmt(t.imputedKeep)}, imputed)` : "";
    L.push(
      `  ${clock(t.start, serveBy).padEnd(5)}–${clock(t.end, serveBy).padEnd(5)}  ${fmt(t.end - t.start).padStart(12)}  ${who.padEnd(8)} ${label(t)}${where}  [${lanesOf(t).join(", ")}]${keep}`,
    );
    for (const a of t.additions ?? [])
      L.push(
        `  ${clock(a.at, serveBy).padEnd(5)}          ${"".padStart(12)}  ${person.padEnd(8)} add ${a.from} to ${t.node}`,
      );
  }
  const lanes = [...new Set(tl.tasks.flatMap((t) => t.resources))];
  L.push("", "lanes:");
  for (const lane of lanes) {
    const busy = tl.tasks.filter((t) => t.resources.includes(lane) && t.end > t.start);
    L.push(
      `  ${show(lane)}: ` +
        busy
          .map((t) => `${clock(t.start, serveBy)}–${clock(t.end, serveBy)} ${t.inferred ? show(t.node) : t.node}`)
          .join(" · "),
    );
  }
  L.push(
    "",
    `goals: freshness ${tl.goals.F} (waits as a share of storage life), span ${fmt(tl.goals.S)}, overload ${fmt(tl.goals.O)} above 70% per 20 min`,
  );
  if (tl.issues.length) L.push("", "issues:", ...tl.issues.map((i) => `  ! ${i}`));
  return L.join("\n");
}
