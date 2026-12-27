// @vitest-environment jsdom
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as alarm from "../src/ui/alarm.ts";
import { json, renderAt } from "./render.tsx";

const pass = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
// The server is five minutes ahead of this device.
const serverNow = () => new Date(Date.now() + 300_000).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-12-20T17:00:00.000Z"));
  vi.spyOn(alarm, "ring");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function idleCook() {
  const task = { node: "mix", start: -8, end: 0, load: 100, resources: ["cook"], range: { min: 3, max: 8 } };
  const serveBy = "2026-12-20T18:00:00.000Z";
  const events: { id: string; type: string; node: string; text: null; at: string }[] = [];
  const start = () => {
    const event = { id: "e1", type: "timer-start", node: "mix", text: null, at: serverNow() };
    events.push(event);
    return event;
  };
  const { user } = renderAt("/cooks/c1", {
    "GET /api/v1/cooks/c1": () =>
      json({
        id: "c1",
        ref: "batter",
        version: "sha-256:batter",
        title: "Batter",
        params: {},
        choose: {},
        serveBy,
        mode: "jit",
        kitchen: "typical-us-apartment",
        timeline: { mode: "jit", tasks: [task], goals: { F: 0, S: 0, O: 0 }, issues: [] },
        steps: [{ node: "mix", text: "Mix the batter.", ingredients: [], recipe: null }],
        events,
        now: serverNow(),
      }),
    "POST /api/v1/cooks/c1/events": () => json(start(), 201),
    "GET /api/v1/cooks/c1/replan": () => json({ serveBy, tasks: [task], moved: [], issues: [] }),
  });
  const button = await screen.findByRole("button", { name: "Start timer" });
  expect(screen.queryByRole("region", { name: "Timers" })).toBeNull();
  return { startRemotely: start, startHere: () => user.click(button) };
}

test("a poll after an idle spell shows an expired timer without ringing", async () => {
  const { startRemotely } = await idleCook();
  await pass(1);
  startRemotely();
  await pass(9);
  expect(screen.getByText("Time's up")).toBeDefined();
  await pass(10);
  expect(alarm.ring).not.toHaveBeenCalled();
});

test("a poll that first sees a timer between its endpoints rings only at the maximum", async () => {
  const { startRemotely } = await idleCook();
  await pass(5);
  startRemotely();
  await pass(5);
  expect(screen.getByText("Check now. Up to 0:03 more")).toBeDefined();
  await pass(2);
  expect(alarm.ring).not.toHaveBeenCalled();
  await pass(1);
  expect(screen.getByText("Time's up")).toBeDefined();
  expect(alarm.ring).toHaveBeenCalledTimes(1);
  await pass(10);
  expect(alarm.ring).toHaveBeenCalledTimes(1);
});

test("a timer started here after an idle spell still rings at both endpoints", async () => {
  const { startHere } = await idleCook();
  await pass(10);
  await startHere();
  expect(screen.getByText("0:03 left")).toBeDefined();
  await pass(2);
  expect(alarm.ring).not.toHaveBeenCalled();
  await pass(1);
  expect(alarm.ring).toHaveBeenCalledTimes(1);
  await pass(5);
  expect(alarm.ring).toHaveBeenCalledTimes(2);
});
