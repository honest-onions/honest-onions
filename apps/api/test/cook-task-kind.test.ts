import { describe, expect, it } from "vitest";
import { CookTaskSchema } from "../src/routes/cooks.ts";

const task = { node: "arbitrary-id", start: -30, end: 0, load: 100, resources: ["cook"], range: { min: 30, max: 30 } };

describe("Cook task kinds", () => {
  it("keeps the task identity independent of its action", () => {
    const actions = [
      { kind: "step" },
      { kind: "move", target: "stove" },
      { kind: "wash", target: "sink" },
      { kind: "clean", target: "board" },
      { kind: "preheat", target: "oven 2" },
      { kind: "storage", phase: "enter" },
      { kind: "storage", phase: "exit" },
    ];
    for (const action of actions) {
      expect(CookTaskSchema.parse({ ...task, ...action })).toEqual({ ...task, ...action });
    }
  });
  it("requires exactly the metadata of the indicated action", () => {
    for (const action of [
      { kind: "other" },
      { kind: "step", target: "sink" },
      { kind: "move", target: " " },
      { kind: "wash", phase: "enter" },
      { kind: "clean" },
      { kind: "preheat", target: "oven", phase: "exit" },
      { kind: "storage" },
      { kind: "storage", phase: "enter", target: "pan" },
    ]) {
      expect(CookTaskSchema.safeParse({ ...task, ...action }).success).toBe(false);
    }
  });
});
