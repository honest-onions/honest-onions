import { parseQuantity, rat, scaleQuantity } from "@honestonions/recipe-schema";
import { type Expansion, type Library, type XEdge, type XNode, canServe, nodeOfRef, sourcesOf } from "../core/index.ts";
import { secondRound } from "../core/rounds.ts";
import { seconds } from "./duration.ts";
import type { ScheduleOptions } from "./model.ts";

const whole = (e: XEdge) => !e.qty && !e.requires && !e.interject && !e.asNeeded;

// Only a single whole draw into two consecutive, fixed-time passive operations is repeatable.
function stage(x: XNode): boolean {
  const op = x.node;
  const [draw] = x.inputs;
  return (
    op.kind === "op" &&
    op.time?.attention === "passive" &&
    typeof op.time.duration === "string" &&
    seconds(op.time.duration) > 0 &&
    !op.storage &&
    !op.effects &&
    !op.out &&
    !op.role &&
    !op.place &&
    !x.after.length &&
    !x.control?.length &&
    x.inputs.length === 1 &&
    draw !== undefined &&
    whole(draw)
  );
}

/** Prepare the Cook's draws, dependencies and vessel counts without changing the recipe or its expansion.
 * @experimental
 */
export function inRounds(exp: Expansion, lib: Library, equipment: ScheduleOptions["equipment"], issues: string[]) {
  const counts = new Map<string, number>();
  if (!equipment || !exp.nodes.some((n) => n.rounds)) return { expansion: exp, counts };
  const { registry, kitchen } = equipment;
  const nodes = new Map(exp.nodes.map((n) => [n.path, n]));
  const excluded = new Set(Object.values(exp.outputs).map(nodeOfRef));
  for (const x of exp.nodes)
    for (const edge of x.control ?? []) excluded.add(edge.type === "start-when" ? edge.from : edge.with);
  const consumerOf = (path: string) => {
    if (excluded.has(path)) return;
    const users = exp.nodes.filter((x) => sourcesOf(x).includes(path));
    if (users.length === 1) return users[0];
  };

  for (const first of exp.nodes) {
    const plan = first.rounds;
    if (!plan || first.node.id !== plan.first || !stage(first)) continue;
    const {
      slot,
      counts: [a, b],
    } = plan;
    const impl = lib.implementations.get(first.impl);
    const type = impl?.equipment?.[slot]?.type;
    if (!impl || !type) continue;
    const vessel = registry.types.get(type);
    if (!vessel?.vessel || vessel.preheat) continue;
    if (impl.nodes.some((n) => n.kind === "op" && n.uses?.includes(slot) && n.id !== plan.first && n.id !== plan.last))
      continue;
    const items = kitchen.items.filter((i) => canServe(registry, i.type, type));
    if (!items.length || items.some((i) => i.type !== type)) continue;
    const available = items.reduce((sum, i) => sum + i.count, 0);
    if (available >= a + b) continue;

    const prefix = first.path.slice(0, first.path.lastIndexOf("/") + 1);
    const draw = first.inputs[0];
    const source = draw && nodes.get(draw.from);
    const storage = source?.node.kind === "op" ? source.node.storage : undefined;
    const hold = storage?.[0];
    if (!hold?.max || hold.condition || storage?.length !== 1 || seconds(hold.max) <= 0) continue;
    const last = consumerOf(first.path);
    if (
      !source ||
      consumerOf(source.path) !== first ||
      !last ||
      last.path !== prefix + plan.last ||
      last.impl !== first.impl ||
      last.rounds?.slot !== slot ||
      !stage(last) ||
      last.inputs[0]?.from !== first.path
    )
      continue;
    const next = consumerOf(last.path);
    if (!next || next.node.kind !== "op" || next.rounds) continue;
    const [take, extra] = next.inputs.filter((e) => nodeOfRef(e.from) === last.path);
    if (!take || extra || take.from !== last.path || !whole(take)) continue;

    // A vessel holds one portion. An item's concurrent operation limit cannot create more vessels.
    const minimum = Math.max(a, b);
    if (available < minimum) {
      issues.push(shortage(prefix + slot, minimum, vessel.slug, available));
      // Keep the ordinary unsplit diagnostic timeline, reserving all items that actually exist.
      counts.set(first.path, available);
      counts.set(last.path, available);
      continue;
    }

    // Each round takes its own share of the original output. The first round releases
    // the vessels before the second starts. Both cooled portions reach assembly.
    const again = secondRound(first.path);
    const end = secondRound(last.path);
    const portion = (n: number) => ({ from: source.path, qty: scaleQuantity(parseQuantity("100 %"), rat(n, a + b)) });
    nodes.set(first.path, { ...first, inputs: [portion(a)] });
    nodes.set(again, { ...first, path: again, inputs: [portion(b)], after: [last.path] });
    nodes.set(end, { ...last, path: end, inputs: [{ from: again }] });
    const consumer = nodes.get(next.path) ?? next;
    nodes.set(next.path, { ...consumer, inputs: [...consumer.inputs, { from: end }] });
    counts.set(first.path, a);
    counts.set(last.path, a);
    counts.set(again, b);
    counts.set(end, b);
  }
  return { expansion: { ...exp, nodes: [...nodes.values()] }, counts };
}

/** A slot's minimum requirement and the actual capacity of the kitchen.
 * @experimental
 */
export const shortage = (slots: string, n: number, types: string, capacity: number) =>
  `${slots}: needs ${n} ${types}, the kitchen has ${capacity}`;
