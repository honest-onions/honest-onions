import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";
import { accessLost, privateCall, type Schemas } from "../api/client.ts";
import { useApi } from "../api/context.ts";
import { useTiming } from "../api/timing.ts";
import { useLoad } from "../api/useLoad.ts";
import { armSound } from "../ui/alarm.ts";
import { BatchVisit, CookBatches, useCookVisit } from "../ui/cook-batches.tsx";
import { Loaded } from "../ui/loaded.tsx";
import { Page } from "../ui/page.tsx";
import { FocusTranscript } from "../ui/focus-transcript.tsx";
import { StepMedia } from "../ui/step-media.tsx";
import type { Timer } from "../ui/timers.tsx";
import { rangeOf, runningTimers, Timers, useAlarms, useNow } from "../ui/timers.tsx";
import { useWakeLock } from "../ui/useWakeLock.ts";
import { useWrite } from "../ui/useWrite.ts";

type Cook = Schemas["Cook"];
type Step = Schemas["CookStep"];
type Task = Schemas["CookTask"];
type Replan = Schemas["CookReplan"];
type EventType = Schemas["CookEventType"];

/** The part of a recorded event a visit reads: its id, its type, the step it names, and when it happened. */
type Recorded = Pick<Schemas["CookEvent"], "id" | "type" | "node" | "at">;

/** The words for a Cook that can't be shown; anything else keeps `Loaded`'s default. */
function failureOf(status: number): string | undefined {
  if (status === 404) return "We couldn't find that cook.";
  return undefined;
}

/**
 * Only step-start puts a step in Running. A timer also starts the overrun clock, even if it's stopped
 * later. Step-done ends both, regardless of the order the events arrived.
 */
function stepProgress(steps: readonly Step[], events: readonly Recorded[]) {
  const nodes = new Set(steps.map((step) => step.node));
  const done = new Set<string>();
  const started = new Set<string>();
  const startedAt = new Map<string, number>();
  for (const { node, type, at } of events) {
    if (node === null || !nodes.has(node) || done.has(node)) continue;
    if (type === "step-done") {
      done.add(node);
      startedAt.delete(node);
      continue;
    }
    if (type !== "step-start" && type !== "timer-start") continue;
    if (type === "step-start") started.add(node);
    const time = Date.parse(at);
    const first = startedAt.get(node);
    if (first === undefined || time < first) startedAt.set(node, time);
  }
  const waiting: Step[] = [];
  const running: Step[] = [];
  for (const step of steps) {
    if (done.has(step.node)) continue;
    if (started.has(step.node)) running.push(step);
    else waiting.push(step);
  }
  return { waiting, running, startedAt };
}

/** A moment as the cook reads it, in their own time zone. */
function timeOf(when: Date | string): string {
  return new Date(when).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** The server's clock offset from this device's, from a Cook's `now`; zero when it's missing or unparseable. */
function offsetOf(now: string | undefined, device: number): number {
  if (now === undefined) return 0;
  const server = Date.parse(now);
  return Number.isNaN(server) ? 0 : server - device;
}

/** The server's events plus this visit's that the server's list doesn't have, in `at` order (a stable sort). */
function mergeEvents(server: readonly Recorded[], visit: readonly Recorded[]): Recorded[] {
  const seen = new Set(server.map((event) => event.id));
  const merged = [...server, ...visit.filter((event) => !seen.has(event.id))];
  return merged.sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/** Waiting steps sorted by their task's start in the latest replan, else the stored timeline (stable). */
function orderWaiting(waiting: readonly Step[], replan: Replan | undefined, tasks: readonly Task[]): readonly Step[] {
  if (replan === undefined || replan.tasks.length === 0) return waiting;
  const startOf = (node: string): number =>
    replan.tasks.find((task) => task.node === node)?.start ??
    tasks.find((task) => task.node === node)?.start ??
    Number.POSITIVE_INFINITY;
  return waiting
    .map((step) => ({ step, start: startOf(step.node) }))
    .sort((left, right) => left.start - right.start)
    .map((entry) => entry.step);
}

/**
 * The lines saying what to add to a step and when, from its task's additions. Times count from `started` when
 * the step is running, else from its planned start.
 */
function Additions({
  step,
  task,
  serveBy,
  started,
}: {
  step: Step;
  task: Task | undefined;
  serveBy: string;
  started: number | undefined;
}) {
  if (task?.additions === undefined || task.additions.length === 0) return null;
  const start = started ?? Date.parse(serveBy) + task.start * 1000;
  const parts = new Map<string, number>();
  for (const { from } of task.additions) parts.set(from, (parts.get(from) ?? 0) + 1);
  return (
    <ul aria-label="Additions">
      {task.additions.map((addition) => {
        const source = step.additions?.find((candidate) => candidate.from === addition.from);
        const amount = typeof source?.amount === "string" ? ` (${source.amount})` : "";
        const count = parts.get(addition.from) ?? 1;
        const split = count > 1 ? `, in ${String(count)} parts` : "";
        return (
          <li key={`${addition.from}@${String(addition.at)}`}>
            {timeOf(new Date(start + (addition.at - task.start) * 1000))}: add {source?.name ?? addition.from}
            {amount}
            {split}
          </li>
        );
      })}
    </ul>
  );
}

/** What goes wrong short of or past a step's endpoint, under its words. */
function Warnings({ step }: { step: Step }) {
  if (step.warnings === undefined) return null;
  return (
    <ul aria-label="Warnings">
      {step.warnings.map((warning) => (
        <li key={warning}>{warning}</li>
      ))}
    </ul>
  );
}

/** One cook's steps, one at a time: what's now, what's running, and what's coming. */
function Focus({ cook }: { cook: Cook }) {
  useWakeLock();
  const api = useApi();
  // The Cook's events as last fetched, plus the events this visit recorded; a finished step never waits on a refetch.
  const [serveBy, setServeBy] = useState(cook.serveBy);
  const [serverEvents, setServerEvents] = useState<readonly Recorded[]>(cook.events);
  const [visitEvents, setVisitEvents] = useState<readonly Recorded[]>([]);
  const events = useMemo(() => mergeEvents(serverEvents, visitEvents), [serverEvents, visitEvents]);
  const { blocked } = useCookVisit();
  const { choice } = useTiming();
  const { saving: recording, message, write } = useWrite();
  const unavailable = blocked || choice.state === "failed";
  const checking = choice.state === "loading";
  const saving = recording || unavailable || checking;
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), [blocked]);
  const [replan, setReplan] = useState<Replan>();
  const [replanFailed, setReplanFailed] = useState(false);
  const replanSeq = useRef(0);
  const localEventId = useRef(0);
  // The steps already replanned on their own, so one that overruns asks once, not on every tick.
  const autoReplanned = useRef(new Set<string>());

  const { waiting, running, startedAt } = useMemo(() => stepProgress(cook.steps, events), [cook.steps, events]);
  const [current, ...coming] = orderWaiting(waiting, replan, cook.timeline.tasks);
  const additionsFor = (step: Step) => (
    <Additions
      step={step}
      task={
        replan?.tasks.find((task) => task.node === step.node) ??
        cook.timeline.tasks.find((task) => task.node === step.node)
      }
      serveBy={serveBy}
      started={startedAt.get(step.node)}
    />
  );

  // A step runs without the cook while its task needs none of their attention; a step with no task (an L0
  // recipe's op) is done by hand.
  const passive = (step: Step) => cook.timeline.tasks.some((task) => task.node === step.node && task.load === 0);

  const record = (type: EventType, node: string) => {
    if (saving || pending.current) return;
    const binding =
      choice.state === "ready" ? choice.data.binding : choice.state === "unavailable" ? choice.binding : undefined;
    const expected = choice.state === "ready" && choice.data.personal?.enabled ? choice.data.personal.revision : null;
    const request = new AbortController();
    pending.current = request;
    return write(async () => {
      const { data, response } = await api.POST("/api/v1/cooks/{id}/events", {
        ...privateCall(request.signal).options,
        params: { path: { id: cook.id } },
        body: { type, node, ...(binding ? { timing: { binding, expected } } : {}) },
      });
      if (request.signal.aborted || accessLost(response.status)) return;
      if (!response.ok) return "That didn't save. Try again.";
      const answeredAt = data?.at;
      const at = answeredAt === undefined ? new Date().toISOString() : answeredAt;
      const id = data?.id ?? `${type}-${node}-${String(++localEventId.current)}`;
      setVisitEvents((recorded) => [...recorded, { id, type, node, at }]);
      return undefined;
    }, "That didn't save. Try again.").finally(() => {
      pending.current = null;
    });
  };

  /** Replaces the shown timeline with the one the API replans from what has happened, or says it couldn't. */
  const askReplan = useCallback(async () => {
    const seq = ++replanSeq.current;
    try {
      const { data, response } = await api.GET("/api/v1/cooks/{id}/replan", {
        params: { path: { id: cook.id } },
      });
      if (seq !== replanSeq.current) return;
      if (!response.ok || data === undefined) {
        setReplanFailed(true);
        return;
      }
      setReplan(data);
      setReplanFailed(false);
    } catch {
      if (seq !== replanSeq.current) return;
      setReplanFailed(true);
    }
  }, [api, cook.id]);

  // A timer can outlast its step, and stopping a timer leaves the step running until step-done.
  // Keep the clock ticking for both countdowns and overruns.
  const timers = useMemo(
    () => runningTimers(cook.steps, cook.timeline.tasks, events),
    [cook.steps, cook.timeline.tasks, events],
  );
  const { now: deviceNow, setNow: setDeviceNow } = useNow(timers.length > 0 || startedAt.size > 0);
  const [offset, setOffset] = useState(() => offsetOf(cook.now, deviceNow));

  // Fetches the Cook every ten seconds while the page is open, one request at a time, so another device's
  // events and serving time changes show here. The stored timeline stays relative to the deadline.
  useEffect(() => {
    let inFlight = false;
    const abort = new AbortController();
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { data, response } = await api.GET("/api/v1/cooks/{id}", {
          params: { path: { id: cook.id } },
          signal: abort.signal,
        });
        if (abort.signal.aborted || !response.ok || data === undefined) return;
        // Replace the last tick alongside the events, even if the device clock moved backward while idle.
        // The first render sees the server's time and subsequent ticks use the same offset.
        const device = Date.now();
        setDeviceNow(device);
        setOffset(offsetOf(data.now, device));
        setServerEvents(data.events);
        if (data.serveBy !== serveBy) {
          // Discard both the displayed replan and any pending answer for the previous deadline.
          ++replanSeq.current;
          setReplan(undefined);
          setReplanFailed(false);
          autoReplanned.current.clear();
          setServeBy(data.serveBy);
        }
      } catch {
        // A failed refetch is silent; the next one still runs.
      } finally {
        inFlight = false;
      }
    };
    const tick = setInterval(() => {
      void refresh();
    }, 10_000);
    return () => {
      abort.abort();
      clearInterval(tick);
    };
  }, [api, cook.id, serveBy, setDeviceNow]);

  const now = deviceNow + offset;
  useAlarms(timers, now);

  // Replans once each time a running step passes its longest time, so the cook sees the new serve time.
  useEffect(() => {
    for (const [node, started] of startedAt) {
      if (autoReplanned.current.has(node)) continue;
      const range = rangeOf(cook.timeline.tasks, node);
      if (!range || now - started < (range.max ?? range.min) * 1000) continue;
      autoReplanned.current.add(node);
      void askReplan();
    }
  }, [now, startedAt, cook.timeline.tasks, askReplan]);
  const offerTimer = (step: Step) =>
    rangeOf(cook.timeline.tasks, step.node) !== undefined && !timers.some((timer) => timer.node === step.node);
  const startTimer = (step: Step) => {
    // Sound is blocked until a tap, so the tap that starts the timer is also the one that readies it.
    armSound();
    void record("timer-start", step.node);
  };

  const next = (step: Step) => {
    void record(passive(step) ? "step-start" : "step-done", step.node);
  };

  const stopTimer = (timer: Timer) => {
    void record("timer-stop", timer.node);
  };

  const available = current === undefined ? running : [current, ...running];
  const startable = available.filter(offerTimer);

  const scope = JSON.stringify([
    cook.id,
    current?.node,
    running.map((step) => step.node),
    startable.map((step) => step.node),
    timers.map((timer) => [timer.node, timer.startedAt]),
  ]);

  return (
    <>
      {unavailable ? (
        <p role="status">Can't save progress. Reload to check your sign-in and household.</p>
      ) : checking ? (
        <p role="status">Checking timing choices…</p>
      ) : choice.state === "unavailable" ? (
        <p role="status">Couldn't check timing. Progress will save without personal timing.</p>
      ) : null}
      <FocusTranscript
        scope={scope}
        saving={saving}
        current={
          current === undefined
            ? undefined
            : {
                node: current.node,
                text: current.text,
                run: () => {
                  next(current);
                },
              }
        }
        starts={startable.map((step) => ({
          node: step.node,
          text: step.text,
          run: () => {
            startTimer(step);
          },
        }))}
        stops={timers.map((timer) => ({
          node: timer.node,
          text: timer.text,
          run: () => {
            stopTimer(timer);
          },
        }))}
      />
      <section aria-label="Now">
        {current === undefined ? (
          <p className="cook-now">{running.length === 0 ? "All done." : "Waiting on what's running."}</p>
        ) : (
          <>
            <p className="cook-now">{current.text}</p>
            <Warnings step={current} />
            <StepMedia cookId={cook.id} step={current} />
            {current.recipe === null ? null : <p>{current.recipe}</p>}
            {current.ingredients.length === 0 ? null : (
              <ul>
                {current.ingredients.map((ingredient, index) => (
                  <li key={`${current.node}:${String(index)}`}>
                    {ingredient.amount === null ? ingredient.name : `${ingredient.name}: ${ingredient.amount}`}
                  </li>
                ))}
              </ul>
            )}
            {additionsFor(current)}
            <button
              type="button"
              className="cook-next"
              disabled={saving}
              onClick={() => {
                next(current);
              }}
            >
              Next
            </button>
            {offerTimer(current) ? (
              <button
                type="button"
                className="cook-timer-start"
                disabled={saving}
                onClick={() => {
                  startTimer(current);
                }}
              >
                Start timer
              </button>
            ) : null}
          </>
        )}
      </section>
      {cook.timeline.issues.length === 0 ? null : (
        <section aria-label="Problems">
          <h2>Problems</h2>
          <ul>
            {cook.timeline.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </section>
      )}
      <button
        type="button"
        className="cook-replan"
        onClick={() => {
          void askReplan();
        }}
      >
        Replan
      </button>
      <Timers timers={timers} now={now} saving={saving} onStop={stopTimer} />
      <CookBatches id={cook.id} title={cook.title} disabled={unavailable || checking} />
      {running.length === 0 ? null : (
        <section aria-label="Running">
          <h2>Running</h2>
          <ul>
            {running.map((step) => (
              <li key={step.node}>
                {step.text}
                <Warnings step={step} />
                <StepMedia cookId={cook.id} step={step} />
                {additionsFor(step)}
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    void record("step-done", step.node);
                  }}
                >
                  Done
                </button>
                {offerTimer(step) ? (
                  <button
                    type="button"
                    className="cook-timer-start"
                    disabled={saving}
                    onClick={() => {
                      startTimer(step);
                    }}
                  >
                    Start timer
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      )}
      {coming.length === 0 ? null : (
        <section aria-label="Coming up">
          <h2>Coming up</h2>
          <ul>
            {coming.map((step) => (
              <li key={step.node}>{step.text}</li>
            ))}
          </ul>
        </section>
      )}
      {replan === undefined ? null : (
        <section aria-label="Replanned">
          <h2>Replanned</h2>
          {replan.moved.length === 0 ? (
            <p>Still on time: nothing moves.</p>
          ) : (
            <>
              <p>New serve time: {timeOf(replan.serveBy)}</p>
              <ul>
                {replan.moved.map((move) => (
                  <li key={move.node}>
                    {cook.steps.find((step) => step.node === move.node)?.text ?? move.node} at{" "}
                    {timeOf(new Date(Date.parse(serveBy) + move.start * 1000))}
                  </li>
                ))}
              </ul>
            </>
          )}
          {replan.issues.length === 0 ? null : (
            <ul aria-label="Problems">
              {replan.issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          )}
        </section>
      )}
      {replanFailed ? <p role="alert">Couldn't replan. Try again.</p> : null}
      {!unavailable && message && <p role="alert">{message}</p>}
    </>
  );
}

/** A Cook's focus mode: one step at a time, from the step the events left off at. */
export function CookPage() {
  const id = useParams().cookId ?? "";
  return (
    <BatchVisit key={id}>
      <CookVisit id={id} />
    </BatchVisit>
  );
}

function CookVisit({ id }: { id: string }) {
  const { visit } = useCookVisit();
  return visit === null ? null : <CookView key={visit} id={id} />;
}

function CookView({ id }: { id: string }) {
  const api = useApi();
  const load = useCallback(
    (signal: AbortSignal) =>
      api.GET("/api/v1/cooks/{id}", { ...privateCall(signal).options, params: { path: { id } } }),
    [api, id],
  );
  const cook = useLoad(load);
  const title = cook.state === "ready" ? cook.data.title : "Cook";
  return (
    <Page title={title}>
      <Loaded load={cook} failure={failureOf}>
        {(data) => (data.id === id ? <Focus cook={data} /> : null)}
      </Loaded>
    </Page>
  );
}
