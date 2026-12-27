import type { Schemas } from "../api/client.ts";
import { runningTimers, statusOf } from "./timers.tsx";

type CookScope = { householdId: string; cookId: string };
type Participant = CookScope & { personId: string };

/** A task joined to its step by expanded node path. Prerequisites name those same paths. */
type AssignedTask = Schemas["CookTask"] &
  Schemas["CookStep"] & {
    personId: string;
    prerequisites: readonly string[];
  };

/** One household's supplied Cook, with tasks in timeline order. */
export type SharedTimeline = CookScope & {
  serveBy: string;
  people: readonly { id: string; name: string }[];
  tasks: readonly AssignedTask[];
};

/** A simulated Cook event with the identity of the person who recorded it. */
export type SharedCookEvent = Participant & Pick<Schemas["CookEvent"], "id" | "type" | "node" | "at">;

function sameCook(a: CookScope, b: CookScope): boolean {
  return a.householdId === b.householdId && a.cookId === b.cookId;
}

/** Replay each event once, in time order. Either participant can tend a shared timer. */
function eventsThrough(
  scope: CookScope,
  tasks: ReadonlyMap<string, AssignedTask>,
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
  const done = new Set(history.filter((event) => event.type === "step-done").map((event) => event.node));
  const started = new Set(history.filter((event) => event.type === "step-start").map((event) => event.node));
  const mine = tasks.filter((task) => task.personId === viewer.personId && !done.has(task.node));
  const timers = runningTimers(tasks, tasks, history);
  const deadline = Date.parse(timeline.serveBy);

  function progress(task: AssignedTask) {
    const pending = task.prerequisites.filter((node) => !done.has(node));
    if (pending.length === 0) return started.has(task.node) ? "In progress" : "Ready";
    const waiting = pending.map((node) => {
      const step = byNode.get(node);
      if (step === undefined) return "an unavailable step";
      const who = step.personId === viewer.personId ? "you" : people.get(step.personId);
      return `${who ?? "another person"} to finish “${step.text}”`;
    });
    const late = now > deadline + task.start * 1000;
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
