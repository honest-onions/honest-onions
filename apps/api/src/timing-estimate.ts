import { compareCodeUnits } from "@honestonions/engines/core";
import { estimateStepTime, type Task } from "@honestonions/engines/schedule";
import { isCanonicalQuantity } from "@honestonions/recipe-schema";
import { collectTimingSamples, type TimingConsent, type TimingCook, type TimingEvent } from "./timing-samples.ts";

// Bind using the expansion. cookSteps()'s display amounts lose precision.
interface StepBinding {
  readonly node: string;
  readonly implementationId: string;
  readonly quantity: string;
}

interface BoundCook extends TimingCook {
  readonly steps: readonly StepBinding[];
  readonly timeline: { readonly tasks: readonly Pick<Task, "node" | "kind" | "resources">[] };
}

interface Target extends StepBinding {
  readonly namespaceId: string;
  readonly userId: string;
  readonly version: string;
  readonly equipment: readonly string[];
}

/** The equipment lanes of one stored task, independent of the cook's attention. */
export function timingEquipment(task: Pick<Task, "resources">): string[] {
  return task.resources.filter((resource) => resource !== "cook").sort(compareCodeUnits);
}

function matches(cook: BoundCook, target: Target, equipment: readonly string[]): boolean {
  if (cook.version !== target.version) return false;
  const [step, anotherStep] = cook.steps.filter(({ node }) => node === target.node);
  if (anotherStep || step?.implementationId !== target.implementationId || step.quantity !== target.quantity)
    return false;
  const [task, anotherTask] = cook.timeline.tasks.filter(({ node }) => node === target.node);
  if (!task || anotherTask || task.kind !== "step") return false;
  const used = timingEquipment(task);
  return used.length === equipment.length && used.every((resource, i) => resource === equipment[i]);
}

/**
 * Estimate one private step from attributed events and a caller-supplied prior.
 * Rebuild the observations under current household permission on every call.
 */
export function estimatePrivateStepTime(
  target: Target,
  priorSeconds: number,
  cooks: readonly BoundCook[],
  events: readonly (TimingEvent & { readonly userId: string })[],
  collectedAt: Date,
  consent?: TimingConsent,
) {
  if (!target.userId.trim() || !target.implementationId.trim() || !isCanonicalQuantity(target.quantity))
    return estimateStepTime(priorSeconds, []);

  const equipment = target.equipment.toSorted(compareCodeUnits);
  const household = cooks.filter((cook) => cook.namespaceId === target.namespaceId);
  const stepEvents = events.filter((event) => event.namespaceId === target.namespaceId && event.node === target.node);
  const byCook = Map.groupBy(stepEvents, (event) => event.cookId);
  const elapsedMs: number[] = [];
  // Replayed Cook bindings cannot add evidence. Ignore conflicting bindings.
  for (const [id, bindings] of Map.groupBy(household, (cook) => cook.id)) {
    const cook = bindings[0];
    const history = byCook.get(id);
    if (!cook || !history || !bindings.every((binding) => matches(binding, target, equipment))) continue;
    // Any household member's earlier progress can disqualify this step.
    // Once eligible, only the requested user's own pair can supply its duration.
    if (!collectTimingSamples(target.namespaceId, cook, history, collectedAt, consent).length) continue;
    const personal = history.filter((event) => event.userId === target.userId);
    const [sample] = collectTimingSamples(target.namespaceId, cook, personal, collectedAt, consent);
    if (sample) elapsedMs.push(sample.elapsedMs);
  }
  return estimateStepTime(priorSeconds, elapsedMs, "milliseconds");
}
