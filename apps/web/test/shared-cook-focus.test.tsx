// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { SharedCookFocus, type SharedCookEvent, type SharedTimeline } from "../src/ui/shared-cook-focus.tsx";

afterEach(cleanup);

const scope = { householdId: "home", cookId: "run" };
const prep = { ...scope, personId: "prep" };
const finish = { ...scope, personId: "finish" };
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, seconds)).toISOString();
const task = {
  node: "base/mix",
  personId: prep.personId,
  text: "Mix the base",
  prerequisites: [],
  start: -120,
  end: -60,
  load: 100,
  kind: "step" as const,
  range: { min: 60 },
  resources: ["cook"],
  ingredients: [],
  recipe: null,
};
const timeline: SharedTimeline = {
  ...scope,
  serveBy: at(120),
  people: [
    { id: "prep", name: "Blue" },
    { id: "finish", name: "Green" },
  ],
  tasks: [
    task,
    { ...task, node: "top/mix", text: "Mix the topping" },
    {
      ...task,
      node: "serve",
      personId: finish.personId,
      text: "Plate the base",
      prerequisites: [task.node],
      start: -60,
      end: 0,
    },
  ],
};
const done: SharedCookEvent = { ...prep, id: "d", type: "step-done", node: task.node, at: at(75) };
const timer: SharedCookEvent = { ...prep, id: "t", type: "timer-start", node: task.node, at: at(0) };

function preview(viewer: typeof prep, events: SharedCookEvent[], seconds: number, plan = timeline) {
  return <SharedCookFocus timeline={plan} viewer={viewer} events={events} now={Date.parse(at(seconds))} />;
}

const mine = () => within(screen.getByRole("region", { name: "Your steps" }));

test("a late handoff stays blocked until its exact prerequisite finishes, then updates both views once", () => {
  const { rerender } = render(preview(prep, [], 0));
  expect(mine().getByRole("heading").textContent).toContain("Blue");
  expect(mine().getAllByRole("listitem")).toHaveLength(2);
  expect(mine().queryByText("Plate the base")).toBeNull();

  const other = { ...done, id: "other", node: "top/mix", at: at(30) };
  rerender(preview(finish, [other], 60));
  expect(mine().getByRole("listitem").textContent).toContain("Plate the base");
  expect(mine().getByText("Waiting for Blue to finish “Mix the base”")).toBeDefined();
  expect(mine().queryByText("Mix the topping")).toBeNull();
  rerender(preview(finish, [other, done], 70));
  expect(mine().getByText(/Late handoff.*Waiting for Blue/)).toBeDefined();
  expect(screen.getByRole("status").textContent).toBe("1 of 3 steps complete");

  const events = [other, done, done, { ...done, node: "serve", personId: finish.personId }];
  rerender(preview(finish, events, 75));
  expect(mine().getByText("Ready")).toBeDefined();
  expect(screen.getByRole("status").textContent).toBe("2 of 3 steps complete");
  rerender(preview(prep, events, 75));
  expect(mine().getByText("Your steps are complete.")).toBeDefined();
});

test("both people see the same countdown, and expiry and stop never complete a step", () => {
  const { rerender } = render(preview(prep, [timer], 10));
  expect(screen.getByRole("timer").textContent).toBe("0:50 left");
  rerender(preview(finish, [timer, timer], 10));
  expect(screen.getByRole("region", { name: "Shared timers" }).textContent).toContain("Mix the base");
  expect(screen.getByRole("timer").textContent).toBe("0:50 left");
  rerender(preview(finish, [timer], 60));
  expect(screen.getByRole("timer").textContent).toBe("Time's up");
  expect(mine().getByText(/Waiting for Blue/)).toBeDefined();
  const stop: SharedCookEvent = { ...timer, ...finish, id: "stop", type: "timer-stop", at: at(61) };
  rerender(preview(prep, [timer, stop, { ...timer, at: at(62) }], 63));
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("0 of 3 steps complete");
});

test("unrelated events cannot advance progress, start timers or consume this Cook's event ids", () => {
  const unrelated = [
    { ...done, householdId: "elsewhere" },
    { ...timer, householdId: "elsewhere" },
    { ...done, cookId: "another-run" },
    { ...timer, cookId: "another-run" },
    { ...done, personId: finish.personId },
    { ...done, node: "absent" },
  ];
  const { rerender } = render(preview(finish, unrelated, 80));
  expect(screen.getByRole("status").textContent).toBe("0 of 3 steps complete");
  expect(screen.queryByRole("timer")).toBeNull();
  expect(mine().getByText(/Waiting for Blue/)).toBeDefined();
  rerender(preview(finish, [...unrelated, done], 80));
  expect(mine().getByText("Ready")).toBeDefined();
});

test("switching away from an authorized participant leaves no Cook details", () => {
  const { rerender, container } = render(preview(finish, [timer], 10));
  for (const viewer of [
    { ...finish, householdId: "elsewhere" },
    { ...finish, cookId: "other" },
    { ...finish, personId: "unknown" },
  ]) {
    rerender(preview(viewer, [timer], 10));
    expect(container.textContent).toBe("Cook unavailable.");
  }
});

test("a one-person timeline shows the person's work through completion", () => {
  const solo = { ...timeline, people: [{ id: prep.personId, name: "Blue" }], tasks: [task] };
  const start: SharedCookEvent = { ...timer, type: "step-start" };
  const { rerender } = render(preview(prep, [start], 0, solo));
  expect(mine().getByText("In progress")).toBeDefined();
  expect(screen.queryByText(/Waiting/)).toBeNull();
  rerender(preview(prep, [start, done], 75, solo));
  expect(mine().getByText("Your steps are complete.")).toBeDefined();
  expect(screen.getByRole("status").textContent).toBe("1 of 1 step complete");
});
