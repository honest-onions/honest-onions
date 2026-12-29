import type { OpNode } from "@honestonions/recipe-schema";
import { inferredWindowProblems, opWindowProblems, windowsOf } from "./availability.ts";
import type { Op, ScheduleOptions, Task, Timeline, Window } from "./model.ts";

/** Explicit task ownership and each person's availability, in seconds relative to serving.
 * @experimental
 */
export interface People {
  readonly assigned: ReadonlyMap<string, string>;
  /** The roles each person can fill, by person name. Required only for steps that specify a role. */
  readonly roles?: ReadonlyMap<string, readonly NonNullable<OpNode["role"]>[]>;
  /** A missing entry means the person is unknown. An empty window list imposes no time restriction. */
  readonly available: ReadonlyMap<string, readonly Window[]>;
}

/** A complete roster also supplies the service bindings during validation and replay.
 * @experimental
 */
export function serviceBindings(opts: ScheduleOptions & { readonly people?: People }): ScheduleOptions {
  return opts.people ? { ...opts, service: { ...opts.service, people: opts.people } } : opts;
}

/** A resolved roster key and its normalized availability windows.
 * @experimental
 */
export interface Person {
  readonly name: string;
  readonly windows: readonly Window[];
}

const noPerson = (role: OpNode["role"]) => `no person assigned${role ? ` for role ${role}` : ""}`;
const unknownPerson = "unknown person ";
const missingRole = (role: string) => ` does not have role ${role}`;

/** Recognize the roster lookup errors that personFor checks again, including failed reassignments.
 * @experimental
 */
export function ownerBindingIssue(issue: string, node: string, op: Op | undefined): boolean {
  const prefix = `${node}: `;
  if (!issue.startsWith(prefix)) return false;
  const reason = issue.slice(prefix.length);
  const role = op?.x.node.kind === "op" ? op.x.node.role : undefined;
  return (
    reason === noPerson(role) ||
    reason === noPerson(undefined) ||
    reason.startsWith(unknownPerson) ||
    (role !== undefined && reason.endsWith(missingRole(role)))
  );
}

/** Resolve a task's owner from this Cook's roster, checking the required role before replaying work.
 * @experimental
 */
export function personFor(
  node: string,
  people: People | undefined,
  role: OpNode["role"],
  issues: string[] = [],
): Person | undefined {
  const name = people?.assigned.get(node);
  if (!name) {
    issues.push(`${node}: ${noPerson(role)}`);
    return;
  }
  const available = people?.available.get(name);
  if (available === undefined) {
    issues.push(`${node}: ${unknownPerson}${name}`);
    return;
  }
  if (role && !people?.roles?.get(name)?.includes(role)) {
    issues.push(`${node}: ${name}${missingRole(role)}`);
    return;
  }
  return { name, windows: windowsOf(available) };
}

/** Project only explicitly bound service requirements onto tasks and exported constraints.
 * @experimental
 */
export function assignmentOf(op: Op | undefined, at?: Pick<Task, "start" | "end">): Pick<Task, "assignment"> {
  const station = op?.x.node.kind === "op" && op.x.node.place ? op.station : undefined;
  if (!station && !op?.person) return {};
  const unavailable = op?.person && at && opWindowProblems(op.person.windows, op, at).length > 0;
  return {
    assignment: {
      ...(station ? { station } : {}),
      ...(op?.person ? { person: op.person.name } : {}),
      ...(unavailable ? { unavailable: true } : {}),
    },
  };
}

/** Supplement service assignments with the Cook's explicit owners of ordinary and inferred tasks.
 * A failed role check cannot be overridden by a task owner.
 * @experimental
 */
export function sharedAssignment(op: Op | undefined, task: Task, people: People | undefined): Pick<Task, "assignment"> {
  const service = assignmentOf(op, task);
  if (!people || op?.person || (op?.x.node.kind === "op" && op.x.node.role)) return service;
  const person = personFor(task.node, people, undefined);
  if (!person) return service;
  const problems = op
    ? opWindowProblems(person.windows, op, task)
    : inferredWindowProblems(person.windows, task.node, task);
  return {
    assignment: {
      ...service.assignment,
      person: person.name,
      ...(problems.length ? { unavailable: true } : {}),
    },
  };
}

/** The owner of a step, including its additions.
 * @experimental
 */
export type Occupancy = (node: string | undefined) => Person | undefined;

/**
 * Resolve each task's responsible person before checking the timeline.
 * Passive steps still have an owner. Additions inherit the receiving step's owner.
 * Keep valid assignments when a different task has an unresolved owner.
 *
 * A future planner must choose owners and place individual polls against each
 * person's other commitments. The current validator accounts for intermittent
 * attention through Task.load and does not validate individual poll timestamps.
 * @experimental
 */
export function occupancyOf(ops: ReadonlyMap<string, Op>, timeline: Pick<Timeline, "tasks">, people: People) {
  const issues: string[] = [];
  const owners = new Map<string, Person>();
  const persons = new Map<string, Person>();
  for (const { node } of timeline.tasks) {
    const source = ops.get(node)?.x.node;
    const person = personFor(node, people, source?.kind === "op" ? source.role : undefined, issues);
    if (!person) continue;
    // Intern by name so the same person on two tasks occupies the same lane.
    const owner = persons.get(person.name) ?? person;
    persons.set(person.name, owner);
    owners.set(node, owner);
  }
  const occupancy: Occupancy = (node) => (node === undefined ? undefined : owners.get(node));
  return { occupancy, issues };
}
