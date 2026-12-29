// Target: apps/web/test/focus-additions.test.tsx
// @vitest-environment jsdom
import { localReferenceId } from "@honestonions/recipe-schema";
import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { json, renderAt, type FakeApi } from "./render.tsx";

const NOW = new Date("2026-12-20T17:40:00.000Z");
const SERVE_BY = "2026-12-20T18:00:00.000Z";

const added = (from: string, at: number) => ({ from, at, cost: 15 });
const simmer = (start = -1200) => ({
  node: "simmer",
  start,
  end: start + 1200,
  load: 0,
  resources: [localReferenceId("e", "burner")],
  kind: "step" as const,
  range: { min: 1200 },
  additions: [added("stock", start + 300), added("chop", start + 480), added("stock", start + 600)],
});
const serve = {
  node: "serve",
  start: 0,
  end: 60,
  load: 100,
  resources: ["cook"],
  kind: "step" as const,
  range: { min: 60 },
};

const steps = [
  {
    node: "simmer",
    text: "Simmer the soup.",
    ingredients: [],
    recipe: null,
    additions: [
      { from: "stock", name: "chicken stock", amount: "3 cups" },
      { from: "chop", name: "the chop", amount: null },
    ],
  },
  { node: "serve", text: "Serve.", ingredients: [], recipe: null },
];

const cook = (events: { id: string; type: string; node: string; text: null; at: string }[] = []) => ({
  id: "c1",
  ref: "soup",
  version: "sha-256:soup",
  title: "Soup",
  params: {},
  choose: {},
  serveBy: SERVE_BY,
  mode: "jit",
  kitchen: "typical-us-apartment",
  timeline: { mode: "jit", tasks: [simmer(), serve], goals: { F: 0, S: 0, O: 0 }, issues: [] },
  steps,
  events,
});

const api = (body: unknown = cook()): FakeApi => ({
  "GET /api/v1/cooks/c1": () => json(body),
  "GET /api/v1/cooks/c1/replan": () => json({ serveBy: SERVE_BY, tasks: [simmer(-900), serve], moved: [], issues: [] }),
  "POST /api/v1/cooks/c1/events": () => json({ id: "e1" }, 201),
});

/** `seconds` after serving, as the screen writes a time. */
const clock = (seconds: number) =>
  new Date(Date.parse(SERVE_BY) + seconds * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const lines = (start: number) => [
  `${clock(start + 300)}: add chicken stock (3 cups), in 2 parts`,
  `${clock(start + 480)}: add the chop`,
  `${clock(start + 600)}: add chicken stock (3 cups), in 2 parts`,
];

const region = (name: string) => screen.findByRole("region", { name });
const additions = (element: HTMLElement) =>
  within(within(element).getByRole("list", { name: "Additions" }))
    .getAllByRole("listitem")
    .map((item) => item.textContent);

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("timed additions in focus mode", () => {
  test("the current step lists each addition's planned time, what to add, and how many parts", async () => {
    renderAt("/cooks/c1", api());
    expect(additions(await region("Now"))).toEqual(lines(-1200));
  });

  test("a running step's times count from when it actually started", async () => {
    const started = {
      id: "s",
      type: "step-start",
      node: "simmer",
      text: null,
      at: new Date(Date.parse(SERVE_BY) - 1080 * 1000).toISOString(),
    };
    renderAt("/cooks/c1", api(cook([started])));
    expect(additions(await region("Running"))).toEqual(lines(-1080));
  });

  test("after a replan, a step that hasn't started takes its times from the replanned timeline", async () => {
    const { user } = renderAt("/cooks/c1", api());
    await user.click(await screen.findByRole("button", { name: "Replan" }));
    await region("Replanned");
    expect(additions(await region("Now"))).toEqual(lines(-900));
  });

  test("a new serving time replaces the plan and discards even a pending replan from the old deadline", async () => {
    const held = Promise.withResolvers<Response>();
    const later = new Date(Date.parse(SERVE_BY) + 3_600_000).toISOString();
    let serveBy = SERVE_BY;
    let requests = 0;
    const plan = () =>
      json({ serveBy, tasks: [simmer(-900), serve], moved: [{ node: "simmer", start: -900 }], issues: [] });
    const { user } = renderAt("/cooks/c1", {
      "GET /api/v1/cooks/c1": () => json({ ...cook(), serveBy }),
      "GET /api/v1/cooks/c1/replan": () => (++requests === 2 ? held.promise : plan()),
    });

    const replan = await screen.findByRole("button", { name: "Replan" });
    await user.click(replan);
    await region("Replanned");
    await user.click(replan);
    const stale = plan();
    serveBy = later;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(additions(await region("Now"))).toEqual(lines(3600 - 1200));
    expect(screen.queryByRole("region", { name: "Replanned" })).toBeNull();
    await act(async () => {
      held.resolve(stale);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.queryByRole("region", { name: "Replanned" })).toBeNull();

    await user.click(replan);
    expect((await region("Replanned")).textContent).toContain(`Simmer the soup. at ${clock(3600 - 900)}`);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(additions(await region("Now"))).toEqual(lines(3600 - 900));
  });

  test("a step that nothing is added to shows no additions", async () => {
    const done = { id: "d", type: "step-done", node: "simmer", text: null, at: NOW.toISOString() };
    renderAt("/cooks/c1", api(cook([done])));
    const now = await region("Now");
    expect(now.textContent).toContain("Serve.");
    expect(screen.queryByRole("list", { name: "Additions" })).toBeNull();
  });
});
