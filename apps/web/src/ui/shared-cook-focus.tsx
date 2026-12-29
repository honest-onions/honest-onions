import type { Expansion, Library } from "@honestonions/engines/core";
import { focusSteps } from "@honestonions/engines/render";
import {
  progressOf,
  replan,
  startPrerequisites,
  type ScheduleOptions,
  type Task,
  type Timeline,
} from "@honestonions/engines/schedule";
import type { Schemas } from "../api/client.ts";
import { runningTimers, statusOf } from "./timers.tsx";

type CookScope = { householdId: string; cookId: string };
type Participant = CookScope & { personId: string };

/** A task joined to its step by expanded node path. Prerequisites name those same paths. */
type AssignedTask = Task & {
  text: string;
  personId: string | undefined;
  prerequisites: readonly string[];
  plannedStart?: number;
};

/** One household's supplied Cook, with tasks in timeline order. */
export type SharedTimeline = CookScope & {
  serveBy: string;
  people: readonly { id: string; name: string }[];
  tasks: readonly AssignedTask[];
  issues?: readonly string[];
};

/** A simulated Cook event with the identity of the person who recorded it. */
export type SharedCookEvent = Participant & Pick<Schemas["CookEvent"], "id" | "type" | "node" | "at">;

function sameCook(a: CookScope, b: CookScope): boolean {
  return a.householdId === b.householdId && a.cookId === b.cookId;
}

/** Replay each event once, in time order. Either participant can tend a shared timer. */
function eventsThrough(
  scope: CookScope,
  tasks: ReadonlyMap<string, Pick<AssignedTask, "personId">>,
  people: ReadonlyMap<string, string>,
  events: readonly SharedCookEvent[],
  now: number,
) {
  const seen = new Set<string>();
  return events
    .filter((event) => {
      if (!sameCook(event, scope) || event.node === null || seen.has(event.id)) return false;
      const task = tasks.get(event.node);
      if (task === undefined || !people.has(event.personId)) return false;
      if (event.type !== "timer-start" && event.type !== "timer-stop" && event.personId !== task.personId) return false;
      const at = Date.parse(event.at);
      if (!Number.isFinite(at) || at > now) return false;
      seen.add(event.id);
      return true;
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function sharedProgress(
  timeline: Pick<Timeline, "tasks">,
  serveBy: string,
  history: readonly SharedCookEvent[],
  now: number,
) {
  return progressOf(
    timeline,
    Date.parse(serveBy),
    now,
    history.map((event) => ({ ...event, at: Date.parse(event.at) })),
  );
}

/** Use participant ids as the scheduler's person keys. Display names need not be unique.
 * Supply the same bindings used to schedule the original timeline, including explicit
 * owners of ordinary and inferred tasks in service.people.assigned for a shared Cook.
 */
export type SharedCookPlan = Omit<SharedTimeline, "tasks" | "issues"> & {
  expansion: Expansion;
  library: Library;
  timeline: Timeline;
  options: ScheduleOptions;
};

/** Replan a supplied Cook from the participants' shared history and return props for SharedCookFocus. */
export function previewSharedCook(plan: SharedCookPlan, events: readonly SharedCookEvent[], now: number) {
  const { expansion, library, timeline, options, people, serveBy, householdId, cookId } = plan;
  const names = new Map(people.map((person) => [person.id, person.name]));
  const roster = options.service?.people;
  const nodes = new Map(expansion.nodes.map((node) => [node.path, node.node]));
  function owner(task: Task) {
    const node = nodes.get(task.node);
    // A failed service binding must stay unassigned, even if a name was requested.
    if (task.assignment?.person || (node?.kind === "op" && node.role)) return task.assignment?.person;
    if (roster === undefined && people.length === 1) return people[0]?.id;
    const person = roster?.assigned.get(task.node);
    return person && roster?.available.has(person) ? person : undefined;
  }

  const original = new Map(timeline.tasks.map((task) => [task.node, { personId: owner(task), start: task.start }]));
  const history = eventsThrough(plan, original, names, events, now);
  const progress = sharedProgress(timeline, serveBy, history, now);
  const next = replan(expansion, library, timeline, progress, roster ? { ...options, people: roster } : options);
  const issues = new Set(next.issues);
  const required = startPrerequisites(expansion, library, next, options);
  const labeled = next.tasks.map((task) => {
    const person = task.assignment?.person;
    if (!person) return task;
    return { ...task, assignment: { ...task.assignment, person: names.get(person) ?? "an unknown person" } };
  });
  const steps = focusSteps({ tasks: labeled }, expansion, library);
  const tasks = next.tasks.map((task, index) => {
    const personId = owner(task);
    if (!personId || !names.has(personId)) issues.add(`${task.node}: no participating owner`);
    return {
      ...task,
      personId,
      text: steps[index]?.text ?? task.node,
      prerequisites: required.get(task.node) ?? [],
      plannedStart: original.get(task.node)?.start ?? task.start,
    };
  });
  return {
    timeline: { householdId, cookId, serveBy, people, tasks, issues: [...issues] },
    events: history,
    now,
  };
}

/** A read-only focus preview. Supply the event history and simulated time in milliseconds since the epoch. */
export function SharedCookFocus({
  timeline,
  viewer,
  events,
  now,
}: {
  timeline: SharedTimeline;
  viewer: Participant;
  events: readonly SharedCookEvent[];
  now: number;
}) {
  const people = new Map(timeline.people.map((person) => [person.id, person.name]));
  const name = people.get(viewer.personId);
  if (!sameCook(viewer, timeline) || name === undefined) return <p>Cook unavailable.</p>;

  const { tasks } = timeline;
  const byNode = new Map(tasks.map((task) => [task.node, task]));
  const history = eventsThrough(timeline, byNode, people, events, now);
  const recorded = sharedProgress(timeline, timeline.serveBy, history, now);
  const done = new Set(recorded.done.map((step) => step.node));
  const started = new Set(recorded.running.map((step) => step.node));
  const mine = tasks.filter((task) => task.personId === viewer.personId && !done.has(task.node));
  const timers = runningTimers(tasks, tasks, history);
  const deadline = Date.parse(timeline.serveBy);

  function progress(task: AssignedTask) {
    const pending = task.prerequisites.filter((node) => !done.has(node));
    if (pending.length === 0) {
      if (started.has(task.node)) return "In progress";
      return task.assignment?.unavailable ? "Outside your availability" : "Ready";
    }
    const waiting = pending.map((node) => {
      const step = byNode.get(node);
      if (step?.personId === undefined) return "an unavailable step";
      const who = step.personId === viewer.personId ? "you" : people.get(step.personId);
      return `${who ?? "another person"} to finish “${step.text}”`;
    });
    const late = now > deadline + (task.plannedStart ?? task.start) * 1000;
    return `${late ? "Late handoff. " : ""}Waiting for ${waiting.join(" and ")}`;
  }

  return (
    <>
      <section aria-label="Your steps">
        <h2>Next steps for {name}</h2>
        <div aria-live="polite">
          {mine.length === 0 ? (
            <p>Your steps are complete.</p>
          ) : (
            <ol>
              {mine.map((task, index) => (
                <li key={task.node} aria-atomic="true">
                  <div className={index === 0 ? "cook-now" : undefined}>{task.text}</div>
                  <strong>{progress(task)}</strong>
                </li>
              ))}
            </ol>
          )}
        </div>
      </section>
      <section aria-label="Cook progress">
        <h2>Cook progress</h2>
        <p role="status">
          {done.size} of {tasks.length} {tasks.length === 1 ? "step" : "steps"} complete
        </p>
        {timeline.issues && timeline.issues.length > 0 && (
          <ul aria-label="Schedule issues">
            {timeline.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        )}
      </section>
      {timers.length > 0 && (
        <section aria-label="Shared timers">
          <h2>Shared timers</h2>
          <ul>
            {timers.map((timer) => (
              <li key={timer.node} className="cook-timer">
                <span className="cook-timer-step">{timer.text}</span>
                <span className="cook-timer-status" role="timer">
                  {statusOf(timer, now)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
