import { localReferenceId } from "@honestonions/recipe-schema";
import { describe, expect, it } from "vitest";
import { collectTimingSamples, type TimingConsent, type TimingCook, type TimingEvent } from "../src/timing-samples.ts";

const household = "household-a";
const other = "household-b";
const version = `sha-256:${"a".repeat(64)}`;
const node = "sauce/mix";

function instant(ms: number): Date {
  return new Date(Date.UTC(2026, 0, 1) + ms);
}

const cutoff = instant(60_000);

const granted: TimingConsent = {
  namespaceId: household,
  enabled: true,
  since: instant(0),
};

const withdrawn: TimingConsent = {
  namespaceId: household,
  enabled: false,
};

const cook = {
  namespaceId: household,
  id: "cook-a",
  version,
  ref: "moving-ref",
  title: "Private recipe title",
  steps: [
    { node, text: "Private instruction" },
    { node: "finish", text: "Another private instruction" },
    { node: `preheat@${localReferenceId("e", "oven")}`, text: "Private equipment instruction" },
  ],
  timeline: {
    tasks: [
      { node, kind: "step" },
      { node: "finish", kind: "step" },
      { node: `preheat@${localReferenceId("e", "oven")}`, kind: "preheat" },
    ],
  },
} satisfies Omit<TimingCook, "steps"> & {
  ref: string;
  title: string;
  steps: { node: string; text: string }[];
};

function event(id: string, type: TimingEvent["type"], ms: number, overrides: Partial<TimingEvent> = {}): TimingEvent {
  return {
    namespaceId: household,
    cookId: cook.id,
    id,
    type,
    node,
    at: instant(ms),
    createdAt: instant(ms),
    ...overrides,
  };
}

const start = event("start", "step-start", 1_000);
const done = event("done", "step-done", 4_250);
const history = [start, done];
const sample = { version, node, elapsedMs: 3_250 };

function collect(events: readonly TimingEvent[], consent: TimingConsent = granted) {
  return collectTimingSamples(household, cook, events, cutoff, consent);
}

describe("household timing samples", () => {
  it("defaults to off and leaves ordinary Cook history intact", () => {
    const events = Object.freeze([
      Object.freeze({ ...start, text: "Private start details" }),
      Object.freeze({ ...event("note", "note", 2_000), text: "Private note" }),
      Object.freeze(done),
    ]);
    const before = structuredClone(events);

    expect(collectTimingSamples(household, cook, events, cutoff)).toEqual([]);
    expect(collect(events, withdrawn)).toEqual([]);
    expect(events).toStrictEqual(before);
  });

  it("checks current permission on every collection, including a replay after withdrawal", () => {
    expect(collect(history)).toEqual([sample]);
    expect(collect(history, withdrawn)).toEqual([]);
    expect(collect([...history, event("retry", "step-done", 5_000)], withdrawn)).toEqual([]);
    expect(history).toEqual([start, done]);
  });

  it("does not backfill history or carry a start across a renewed grant", () => {
    const renewed: TimingConsent = { ...granted, since: instant(3_000) };

    expect(collect(history, renewed)).toEqual([]);
    expect(collect(history, { ...granted, since: instant(5_000) })).toEqual([]);

    const next = [
      event("next-start", "step-start", 6_000, { node: "finish" }),
      event("next-done", "step-done", 8_000, { node: "finish" }),
    ];
    expect(collect([...history, ...next], renewed)).toEqual([{ version, node: "finish", elapsedMs: 2_000 }]);
  });

  it("cannot turn retries after opt-in into new samples", () => {
    const consent: TimingConsent = { ...granted, since: instant(3000) };
    const retries = [event("later-start", "timer-start", 4000), event("later-done", "step-done", 6000)];
    expect(collect([...retries, start], consent)).toEqual([]);
    const skew = event("skewed", "step-start", 5000, { createdAt: instant(2000) });
    expect(collect([skew, ...retries], consent)).toEqual([]);
    expect(collect([...retries, skew], consent)).toEqual([]);
    expect(collect([start, event("earlier-done", "step-done", 2000), ...retries], consent)).toEqual([]);
    expect(collect([...retries, event("delayed", "step-start", 4000, { createdAt: instant(2000) })], consent)).toEqual(
      [],
    );
  });

  it("requires occurrence and storage within the current consent period", () => {
    const consent: TimingConsent = { ...granted, since: instant(1_000) };

    expect(collect(history, consent)).toEqual([sample]);
    expect(collect([{ ...start, createdAt: instant(999) }, done], consent)).toEqual([]);
    expect(collect([{ ...start, at: instant(999) }, done], consent)).toEqual([]);
    expect(collect([start, { ...done, createdAt: instant(60_001) }])).toEqual([]);
    expect(collect([start, { ...done, at: instant(60_001) }])).toEqual([]);
  });

  it("rejects missing household identity and mismatched permission or Cook ownership", () => {
    expect(collect(history, { ...granted, namespaceId: other })).toEqual([]);
    expect(collectTimingSamples(other, cook, history, cutoff, granted)).toEqual([]);
    expect(collectTimingSamples(household, { ...cook, namespaceId: other }, history, cutoff, granted)).toEqual([]);
    expect(
      collectTimingSamples("", { ...cook, namespaceId: "" }, history, cutoff, {
        ...granted,
        namespaceId: "",
      }),
    ).toEqual([]);
  });

  it("never pairs events from different households or Cooks, even with matching node ids", () => {
    const foreignStart = { ...start, namespaceId: other };
    const foreignDone = { ...done, namespaceId: other };
    const anotherCook = { ...done, cookId: "cook-b" };

    expect(collect([foreignStart, done])).toEqual([]);
    expect(collect([start, foreignDone])).toEqual([]);
    expect(collect([start, anotherCook])).toEqual([]);
    expect(collect([foreignStart, foreignDone, anotherCook, ...history])).toEqual([sample]);

    expect(
      collectTimingSamples(other, { ...cook, namespaceId: other }, [foreignStart, foreignDone], cutoff, {
        ...granted,
        namespaceId: other,
      }),
    ).toEqual([sample]);
  });

  it("uses the bound Version and full stable node path, exposing only measured fields", () => {
    const events = [
      { ...start, text: "Private start details" },
      { ...event("note", "note", 2_000), text: "Private note" },
      { ...event("change", "deviation", 3_000), text: "Private deviation" },
      { ...done, text: "Private finish details" },
    ];

    expect(collect(events)).toStrictEqual([sample]);

    const anotherVersion = `sha-256:${"b".repeat(64)}`;
    expect(
      collectTimingSamples(household, { ...cook, version: anotherVersion }, events, cutoff, granted),
    ).toStrictEqual([{ version: anotherVersion, node, elapsedMs: 3_250 }]);
  });

  it("counts the earliest start and first completion once despite retries and delivery order", () => {
    const events = [
      event("retry-done", "step-done", 8_000),
      done,
      event("retry-start", "step-start", 2_000),
      start,
      start,
      done,
    ];
    expect(collect(events)).toEqual([sample]);
    expect(collect([...events].reverse())).toEqual([sample]);
    expect(collect([...events, ...events])).toEqual([sample]);
  });

  it("accepts a timer start but requires a step completion", () => {
    const timer = event("timer", "timer-start", 500);
    const stopped = event("stop", "timer-stop", 3_000);

    expect(collect([timer, stopped])).toEqual([]);
    expect(collect([done, start, stopped, timer])).toEqual([{ version, node, elapsedMs: 3_750 }]);
  });

  it("omits unmatched, reversed and zero-length intervals without imputing planned time", () => {
    expect(collect([start])).toEqual([]);
    expect(collect([done])).toEqual([]);
    expect(collect([start, { ...done, node: "finish" }])).toEqual([]);
    expect(collect([start, { ...done, at: instant(500) }])).toEqual([]);
    expect(collect([start, { ...done, at: start.at }])).toEqual([]);
  });

  it("fails closed on invalid timestamps and future consent", () => {
    const invalid = new Date(Number.NaN);

    expect(collect(history, { ...granted, since: invalid })).toEqual([]);
    expect(collect(history, { ...granted, since: instant(60_001) })).toEqual([]);
    expect(collectTimingSamples(household, cook, history, invalid, granted)).toEqual([]);
    expect(collect([{ ...start, at: invalid }, done])).toEqual([]);
    expect(collect([start, { ...done, createdAt: invalid }])).toEqual([]);
  });

  it("excludes missing, unknown and scheduler-inferred nodes", () => {
    for (const candidate of [null, "", "unknown", `preheat@${localReferenceId("e", "oven")}`]) {
      expect(collect(history.map((entry) => ({ ...entry, node: candidate })))).toEqual([]);
    }
  });

  it("accepts a stable L0 op supplied by cookSteps without a scheduled task", () => {
    const l0: TimingCook = {
      ...cook,
      steps: [{ node: "mix" }],
      timeline: { tasks: [] },
    };
    const events = history.map((entry) => ({ ...entry, node: "mix" }));

    expect(collectTimingSamples(household, l0, events, cutoff, granted)).toEqual([
      { version, node: "mix", elapsedMs: 3_250 },
    ]);
  });

  it("returns independent steps in deterministic node order", () => {
    const events = [
      ...history,
      event("finish-done", "step-done", 9_000, { node: "finish" }),
      event("finish-start", "step-start", 5_000, { node: "finish" }),
    ];
    expect(collect(events)).toEqual([{ version, node: "finish", elapsedMs: 4_000 }, sample]);
  });
});
