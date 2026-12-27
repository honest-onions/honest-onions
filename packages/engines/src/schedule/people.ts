import type { Timeline, Window } from "./index.ts";

/** Explicit task ownership and each person's availability, in seconds relative to serving.
 * @experimental
 */
export interface People {
  readonly assigned: ReadonlyMap<string, string>;
  readonly available: ReadonlyMap<string, readonly Window[]>;
}

interface Person {
  readonly name: string;
  readonly windows: readonly Window[];
}

/** The owner of a step, including its additions.
 * @experimental
 */
export type Occupancy = (node: string | undefined) => Person | undefined;

/**
 * Resolve each task's responsible person before checking the timeline.
 * Passive steps still have an owner. Additions inherit the receiving step's owner.
 *
 * A future planner must choose owners and place individual polls against each
 * person's other commitments. The current validator accounts for intermittent
 * attention through Task.load and does not validate individual poll timestamps.
 * @experimental
 */
export function occupancyOf(
  timeline: Timeline,
  people: People,
  normalize: (available: readonly Window[]) => readonly Window[],
): Occupancy | string[] {
  const owners = new Map<string, Person>();
  const persons = new Map<string, Person>();
  const issues: string[] = [];

  for (const { node } of timeline.tasks) {
    const name = people.assigned.get(node);
    if (name === undefined) {
      issues.push(`${node}: no person assigned`);
      continue;
    }

    const available = people.available.get(name);
    if (available === undefined) {
      issues.push(`${node}: unknown person ${name}`);
      continue;
    }

    const person = persons.get(name) ?? { name, windows: normalize(available) };
    persons.set(name, person);
    owners.set(node, person);
  }

  if (issues.length) return issues;
  return (node) => (node === undefined ? undefined : owners.get(node));
}
