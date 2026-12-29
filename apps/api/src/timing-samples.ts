import type { schema } from "@honestonions/db";
import { compareCodeUnits } from "@honestonions/engines/core";
import type { Task } from "@honestonions/engines/schedule";
import type { cookSteps } from "./routes/cooks.ts";

/** Current household permission, with the beginning of its uninterrupted opt-in period. */
export type TimingConsent =
  | { readonly namespaceId: string; readonly enabled: false }
  | { readonly namespaceId: string; readonly enabled: true; readonly since: Date };

/** The immutable Cook binding and stable step paths supplied by cookSteps(). */
export type TimingCook = Readonly<Pick<typeof schema.cooks.$inferSelect, "namespaceId" | "id" | "version">> & {
  readonly steps: readonly Pick<ReturnType<typeof cookSteps>[number], "node">[];
  readonly timeline: {
    readonly tasks: readonly {
      readonly node: string;
      readonly kind: Task["kind"];
    }[];
  };
};

/** Only the stored event fields needed for household isolation and elapsed time. */
export type TimingEvent = Readonly<
  Pick<typeof schema.cookEvents.$inferSelect, "namespaceId" | "cookId" | "id" | "type" | "node" | "at" | "createdAt">
>;

/** One observed elapsed duration, private to the household that requested it. */
export interface TimingSample {
  readonly version: string;
  readonly node: string;
  readonly elapsedMs: number;
}

/** Only these observations contribute to elapsed step time. */
export const TIMING_EVENT_TYPES: readonly TimingEvent["type"][] = ["step-start", "timer-start", "step-done"];

/** Keep expanded recipe steps and L0 ops. Scheduler-added tasks have no stable recipe node. */
export function timingNodes(timeline: TimingCook["timeline"], steps: Iterable<string>): Set<string> {
  const nodes = new Set(steps);
  for (const task of timeline.tasks) if (task.kind !== "step") nodes.delete(task.node);
  return nodes;
}

interface Observation {
  start?: TimingEvent;
  done?: TimingEvent;
}

/**
 * Derive a replacement snapshot for one Cook using current, trusted household consent.
 * A renewed grant starts a new collection period. Never append a replayed snapshot.
 */
export function collectTimingSamples(
  householdId: string,
  cook: TimingCook,
  events: readonly TimingEvent[],
  collectedAt: Date,
  consent?: TimingConsent,
): TimingSample[] {
  if (
    consent?.enabled !== true ||
    householdId.trim() === "" ||
    consent.namespaceId !== householdId ||
    cook.namespaceId !== householdId ||
    cook.id.trim() === "" ||
    cook.version.trim() === ""
  )
    return [];

  const since = consent.since.getTime();
  const cutoff = collectedAt.getTime();
  if (!Number.isFinite(since) || !Number.isFinite(cutoff) || since > cutoff) return [];

  const nodes = timingNodes(
    cook.timeline,
    cook.steps.map((step) => step.node),
  );
  const observations = new Map<string, Observation>();
  const excluded = new Set<string>();

  for (const event of events) {
    if (event.namespaceId !== householdId || event.cookId !== cook.id) continue;
    if (!TIMING_EVENT_TYPES.includes(event.type)) continue;

    const node = event.node;
    if (node === null || node.trim() === "" || !nodes.has(node)) continue;

    // Establish actual Cook progress before checking the consent period.
    // Otherwise a timer restart can obscure an earlier, unconsented start.
    const at = event.at.getTime();
    const stored = event.createdAt.getTime();
    // Client clocks can disagree with storage order. Any evidence of
    // progress before consent disqualifies the entire step, even on retry.
    if (!Number.isFinite(at) || !Number.isFinite(stored) || at < since || stored < since) {
      excluded.add(node);
      continue;
    }
    if (at > cutoff || stored > cutoff) continue;

    const observation: Observation = observations.get(node) ?? {};
    // As in Cook progress, the first step or timer start opens the step
    // and the first step-done closes it. Replays cannot add another sample.
    const key = event.type === "step-done" ? "done" : "start";
    const prior = observation[key];
    if (!prior || at < prior.at.getTime() || (at === prior.at.getTime() && stored < prior.createdAt.getTime()))
      observation[key] = event;
    observations.set(node, observation);
  }

  const samples: TimingSample[] = [];
  for (const node of [...observations.keys()].sort(compareCodeUnits)) {
    const observation = observations.get(node);
    if (observation?.start === undefined || observation.done === undefined) continue;

    // Only measured, positive intervals qualify. Never substitute planned time.
    const { start, done } = observation;
    if (excluded.has(node)) continue;
    const elapsedMs = done.at.getTime() - start.at.getTime();
    if (elapsedMs <= 0 || !Number.isSafeInteger(elapsedMs)) continue;
    samples.push({ version: cook.version, node, elapsedMs });
  }
  return samples;
}
