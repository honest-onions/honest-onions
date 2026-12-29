import { describe, expect, it } from "vitest";
import { estimatePrivateStepTime } from "../src/timing-estimate.ts";
import type { TimingConsent, TimingEvent } from "../src/timing-samples.ts";

const target = {
  namespaceId: "household",
  userId: "alex",
  implementationId: "sauce",
  version: "bound-version",
  node: "sauce/mix",
  quantity: "1/2 [cup_us]",
  equipment: ["bowl", "whisk"],
};
const granted: TimingConsent = { namespaceId: target.namespaceId, enabled: true, since: new Date(0) };
const cutoff = new Date(5_000_000);
const prior = { seconds: 120, multiplier: 1 };

function cook(id: string) {
  const { namespaceId, version, node, implementationId, quantity } = target;
  return {
    namespaceId,
    id,
    version,
    steps: [{ node, implementationId, quantity }],
    timeline: { tasks: [{ node, kind: "step" as const, resources: ["cook", "whisk", "bowl"] }] },
  };
}

function events(cookId: string, elapsedMs: number, userId = target.userId) {
  function event(type: TimingEvent["type"], at: Date) {
    return {
      namespaceId: target.namespaceId,
      cookId,
      userId,
      id: `${cookId}-${type}`,
      type,
      node: target.node,
      at,
      createdAt: at,
    };
  }
  return [event("step-start", new Date(100)), event("step-done", new Date(100 + elapsedMs))] as const;
}

const a = cook("a");
const history = events("a", 90_000);
const single = { seconds: 114, multiplier: 0.95 };

describe("private step estimates from synthetic Cook histories", () => {
  it("rechecks the household's current grant on every estimate", () => {
    const args = [target, 120, [a], history, cutoff] as const;
    expect(estimatePrivateStepTime(...args)).toStrictEqual(prior);
    expect(estimatePrivateStepTime(...args, granted)).toStrictEqual(single);
    expect(estimatePrivateStepTime(...args, { ...granted, enabled: false })).toStrictEqual(prior);
    expect(estimatePrivateStepTime(...args, { ...granted, since: new Date(101) })).toStrictEqual(prior);
    expect(estimatePrivateStepTime(...args, { ...granted, namespaceId: "other" })).toStrictEqual(prior);
  });

  it("rejects a timer restart after another household member began the step before consent", () => {
    const consent = { ...granted, since: new Date(100) };
    const early = { ...events("a", 1000, "sam")[0], at: new Date(50), createdAt: new Date(50) };
    const restart = { ...history[0], type: "timer-start" as const, at: new Date(150), createdAt: new Date(150) };
    const done = { ...history[1], at: new Date(90_150), createdAt: new Date(90_150) };
    function estimate(first: typeof early) {
      return estimatePrivateStepTime(target, 120, [a], [restart, done, first], cutoff, consent);
    }
    expect(estimate(early)).toStrictEqual(prior);
    expect(estimate({ ...early, at: new Date(120) })).toStrictEqual(prior);
    expect(estimate({ ...early, namespaceId: "other" })).toStrictEqual(single);
    expect(estimate({ ...early, cookId: "b" })).toStrictEqual(single);
    expect(estimate({ ...early, node: "other" })).toStrictEqual(single);
  });

  it("cannot pair events across users, households or Cooks, including reused Cook ids", () => {
    const foreign = events("a", 60_000, "sam");
    const other = history.map((entry) => ({ ...entry, namespaceId: "other" }));
    const mixed = [...foreign, ...other, ...events("b", 30_000)];
    expect(estimatePrivateStepTime(target, 120, [a], [...mixed, history[0]], cutoff, granted)).toStrictEqual(prior);
    expect(
      estimatePrivateStepTime(
        target,
        120,
        [a, { ...a, namespaceId: "other" }],
        [...mixed, ...history],
        cutoff,
        granted,
      ),
    ).toStrictEqual(single);
    expect(
      estimatePrivateStepTime({ ...target, userId: "" }, 120, [a], events("a", 1000, ""), cutoff, granted),
    ).toStrictEqual(prior);
  });

  it("requires the bound Version, Implementation, full path, exact quantity and equipment", () => {
    for (const difference of [
      { version: "other-version" },
      { implementationId: "another-sauce" },
      { node: "mix" },
      { quantity: "1 [cup_us]" },
      { equipment: ["bowl"] },
      { equipment: ["whisk", "pot"] },
    ]) {
      expect(estimatePrivateStepTime({ ...target, ...difference }, 120, [a], history, cutoff, granted)).toStrictEqual(
        prior,
      );
    }
    const inferred = { ...a, timeline: { tasks: [{ ...a.timeline.tasks[0]!, kind: "clean" as const }] } };
    expect(estimatePrivateStepTime(target, 120, [inferred], history, cutoff, granted)).toStrictEqual(prior);
    expect(
      estimatePrivateStepTime(target, 120, [{ ...a, timeline: { tasks: [] } }], history, cutoff, granted),
    ).toStrictEqual(prior);
  });

  it("ignores ambiguous bindings for the same Cook independent of input order", () => {
    const conflict = { ...a, timeline: { tasks: [{ ...a.timeline.tasks[0]!, kind: "clean" as const }] } };
    for (const cooks of [
      [a, conflict],
      [conflict, a],
    ]) {
      expect(estimatePrivateStepTime(target, 120, cooks, history, cutoff, granted)).toStrictEqual(prior);
    }
  });

  it("counts each Cook once and retains shrinkage and outlier resistance across replays", () => {
    const cooks = [a, cook("b"), cook("c"), cook("d")];
    const observations = [...history, ...events("b", 84_000), ...events("c", 90_000), ...events("d", 3_600_000)];
    const replayed = [...observations, ...history].reverse();
    expect(estimatePrivateStepTime(target, 120, [a, ...cooks], replayed, cutoff, granted)).toStrictEqual({
      seconds: 105,
      multiplier: 0.875,
    });
  });

  it("keeps milliseconds through aggregation and rounds only the estimate", () => {
    const estimate = estimatePrivateStepTime(target, 120, [a], events("a", 92_500), cutoff, granted);
    expect(estimate.multiplier).toBeCloseTo(114.5 / 120);
    expect(estimate.seconds).toBe(115);
    expect(estimatePrivateStepTime(target, 120, [a], events("a", 200), cutoff, granted)).toStrictEqual({
      seconds: 108,
      multiplier: 0.9,
    });
  });
});
