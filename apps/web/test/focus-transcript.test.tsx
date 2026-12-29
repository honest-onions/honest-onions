// @vitest-environment jsdom
import { localReferenceId } from "@honestonions/recipe-schema";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter } from "react-router";
import { afterEach, expect, test, vi } from "vitest";
import { createApiClient } from "../src/api/client.ts";
import { App } from "../src/app.tsx";
import { routes } from "../src/routes.tsx";
import { createFocusInput, FocusInput, FocusTranscript, type Transcript } from "../src/ui/focus-transcript.tsx";
import { json, renderAt, type FakeApi } from "./render.tsx";

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const region = (name: string) => screen.findByRole("region", { name });
const status = () => screen.getByRole("status").textContent;

function visibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value });
  fireEvent(document, new Event("visibilitychange"));
}

afterEach(() => {
  Reflect.deleteProperty(document, "visibilityState");
});

function harness() {
  const input = createFocusInput();
  const next = vi.fn();
  const start = vi.fn();
  const stop = vi.fn<(node: string) => void>();
  const stops = [
    { node: "bake", text: "Bake." },
    { node: "cool", text: "Cool." },
  ].map((step) => ({
    ...step,
    run: () => {
      stop(step.node);
    },
  }));
  const view = (scope: string, saving = false, reversed = false) => (
    <FocusInput.Provider value={input}>
      <FocusTranscript
        scope={scope}
        saving={saving}
        current={{ node: "mix", text: "Mix.", run: next }}
        starts={[{ node: "mix", text: "Mix.", run: start }]}
        stops={reversed ? stops.toReversed() : stops}
      />
    </FocusInput.Provider>
  );
  const send = (event: Transcript) => {
    act(() => {
      input.send(event);
    });
  };
  return { input, next, start, stop, view, send };
}

test("ambiguous wording never guesses an action", () => {
  const h = harness();
  render(h.view("one"));
  h.send(h.input.capture("next or stop timer"));
  expect(status()).toContain("next or stop timer");
  expect(h.next).not.toHaveBeenCalled();
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.start).not.toHaveBeenCalled();
});

test("recognition without an active Cook cannot become actionable later", () => {
  const h = harness();
  const early = h.input.capture("next");
  h.send(early);
  const page = render(h.view("one"));
  h.send(early);
  expect(h.next).not.toHaveBeenCalled();
  const late = h.input.capture("next");
  page.unmount();
  h.send(late);
  render(h.view("one"));
  h.send(late);
  expect(h.next).not.toHaveBeenCalled();
});

test("a Cook opened in a hidden tab only accepts fresh commands once visible", () => {
  visibility("hidden");
  const h = harness();
  render(h.view("one"));
  h.send(h.input.capture("next"));
  const delayed = h.input.capture("start timer");
  visibility("visible");
  h.send(delayed);
  expect(h.next).not.toHaveBeenCalled();
  expect(h.start).not.toHaveBeenCalled();
  h.send(h.input.capture("next"));
  expect(h.next).toHaveBeenCalledOnce();
});

test("leaving the tab disconnects immediately and invalidates queued commands even after a quick return", () => {
  const h = harness();
  render(h.view("one"));
  const delayed = h.input.capture("next");
  act(() => {
    visibility("hidden");
    h.input.send(h.input.capture("start timer"));
    visibility("visible");
  });
  h.send(delayed);
  expect(h.start).not.toHaveBeenCalled();
  expect(h.next).not.toHaveBeenCalled();
  h.send(h.input.capture("next"));
  expect(h.next).toHaveBeenCalledOnce();
});

test("a changed screen invalidates choices and delayed recognition even after returning", () => {
  const h = harness();
  const page = render(h.view("one"));
  h.send(h.input.capture("stop timer"));
  const delayed = h.input.capture("next");
  expect(screen.getByText("Which timer?")).toBeDefined();
  page.rerender(h.view("two"));
  expect(screen.queryByText("Which timer?")).toBeNull();
  page.rerender(h.view("one"));
  h.send(delayed);
  expect(h.next).not.toHaveBeenCalled();
  expect(h.stop).not.toHaveBeenCalled();
});

test("touch and spoken cancellation consume the choice without replay", () => {
  const h = harness();
  const page = render(h.view("one"));
  const first = h.input.capture("stop timer");
  h.send(first);
  fireEvent.click(button("Cancel"));
  page.rerender(h.view("one"));
  h.send({ ...first });
  expect(screen.queryByText("Which timer?")).toBeNull();

  const second = h.input.capture("stop timer");
  h.send(second);
  h.send(h.input.capture("cancel"));
  h.send(second);
  expect(status()).toContain("cancelled");
  expect(screen.queryByText("Which timer?")).toBeNull();
  expect(h.stop).not.toHaveBeenCalled();
});

test("an unprompted timer number prevents an older command from advancing the Cook", () => {
  const h = harness();
  render(h.view("one"));
  const delayed = h.input.capture("next");
  h.send(h.input.capture("timer two"));
  h.send(delayed);
  expect(h.next).not.toHaveBeenCalled();
  expect(h.stop).not.toHaveBeenCalled();
});

test("a timer number delivered before the first prompt commits leaves it open for a fresh answer", () => {
  const h = harness();
  render(h.view("one"));
  act(() => {
    h.input.send(h.input.capture("stop timer"));
    h.input.send(h.input.capture("timer two"));
  });
  expect(h.stop).not.toHaveBeenCalled();
  expect(screen.getByText("Which timer?")).toBeDefined();
  h.send(h.input.capture("timer one"));
  expect(h.stop).toHaveBeenCalledExactlyOnceWith("bake");
});

test("only choices captured while this question is visible can answer it", () => {
  const h = harness();
  const page = render(h.view("one"));
  const ask = h.input.capture("stop timer");
  const early = h.input.capture("timer two");
  h.send(ask);
  h.send(early);
  expect(screen.getByText("Which timer?")).toBeDefined();

  const repeat = h.input.capture("stop timer");
  const old = h.input.capture("timer two");
  h.send(repeat);
  h.send(old);
  expect(h.stop).not.toHaveBeenCalled();
  page.rerender(h.view("one"));
  const choice = h.input.capture("timer one");
  const queued = h.input.capture("timer two");
  h.send(choice);
  h.send({ ...choice });
  h.send(queued);
  expect(h.stop).toHaveBeenCalledExactlyOnceWith("bake");
});

test("a replacement question invalidates the previous answer even before React commits", () => {
  const h = harness();
  render(h.view("one"));
  h.send(h.input.capture("stop timer"));
  act(() => {
    h.input.send(h.input.capture("stop timer"));
    h.input.send(h.input.capture("timer two"));
  });
  expect(h.stop).not.toHaveBeenCalled();
  fireEvent.click(button(/Stop timer — Cool/));
  expect(h.stop).toHaveBeenCalledExactlyOnceWith("cool");
});

test("cancelled and reordered timer choices cannot be applied later", () => {
  const h = harness();
  const page = render(h.view("one"));
  h.send(h.input.capture("stop timer"));
  const cancelled = h.input.capture("timer two");
  fireEvent.click(button("Cancel"));
  h.send(cancelled);
  h.send(h.input.capture("stop timer"));
  const delayed = h.input.capture("timer two");
  page.rerender(h.view("one", false, true));
  expect(screen.queryByText("Which timer?")).toBeNull();
  page.rerender(h.view("one"));
  h.send(delayed);
  expect(h.stop).not.toHaveBeenCalled();
});

test("invalid answers leave the numbered choices available for touch or voice", () => {
  const h = harness();
  render(h.view("one"));
  h.send(h.input.capture("timer one"));
  h.send(h.input.capture("stop timer"));
  for (const text of ["timer 0", "timer 3", "timer 1.5", "timer two or one"]) {
    h.send(h.input.capture(text));
    expect(screen.getByText("Which timer?")).toBeDefined();
    expect(status()).toContain("Choose a timer from 1 to 2");
  }
  expect(h.stop).not.toHaveBeenCalled();
  fireEvent.click(button(/Stop timer — Bake/));
  expect(h.stop).toHaveBeenCalledTimes(1);
});

test("a rerender preserves deduplication and rejects out-of-order events", () => {
  const h = harness();
  const page = render(h.view("one"));
  const old = h.input.capture("next");
  const event = h.input.capture("  START   TIMER! ");
  h.send(event);
  page.rerender(h.view("one"));
  h.send({ ...event });
  h.send(old);
  expect(h.start).toHaveBeenCalledTimes(1);
  expect(h.next).not.toHaveBeenCalled();
});

test("recognition during saving is discarded", () => {
  const h = harness();
  const page = render(h.view("one", true));
  const event = h.input.capture("next");
  h.send(event);
  page.rerender(h.view("one"));
  h.send(event);
  expect(h.next).not.toHaveBeenCalled();
});

const step = (node: string, text: string) => ({
  node,
  text,
  ingredients: [],
  recipe: null,
});

const task = (node: string, load: number) => ({
  node,
  load,
  start: -600,
  end: 0,
  resources: load === 0 ? [localReferenceId("e", "oven")] : ["cook"],
  kind: "step" as const,
  range: { min: 600 },
});

const recorded = (type: string, node: string) => ({
  id: `${type}-${node}`,
  type,
  node,
  text: null,
  at: new Date().toISOString(),
});

function apiFor(events: ReturnType<typeof recorded>[] = []) {
  const posted: unknown[] = [];
  const body = {
    id: "c1",
    ref: "cake",
    version: "sha-256:cake",
    title: "Cake",
    params: {},
    choose: {},
    serveBy: "2026-12-20T18:00:00.000Z",
    mode: "jit",
    kitchen: "typical-us-apartment",
    steps: [step("mix", "Mix."), step("bake", "Bake."), step("cool", "Cool.")],
    timeline: {
      mode: "jit",
      tasks: [task("mix", 100), task("bake", 0), task("cool", 100)],
      goals: { F: 0, S: 0, O: 0 },
      issues: [],
    },
    events,
  };
  const fake: FakeApi = {
    "GET /api/v1/cooks/c1": () => json(body),
    "POST /api/v1/cooks/c1/events": async (request) => {
      posted.push(await request.json());
      return json({ id: `local-${String(posted.length)}`, at: new Date().toISOString() }, 201);
    },
  };
  return { fake, posted };
}

/** The same App, routes and fake transport as renderAt, with a recognition provider. */
async function openCook(events: ReturnType<typeof recorded>[] = []) {
  const { fake, posted } = apiFor(events);
  const input = createFocusInput();
  const requests: string[] = [];
  const api = createApiClient(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    requests.push(key);
    return (await fake[key]?.(request)) ?? json({ status: 404 }, 404);
  });
  const router = createMemoryRouter(routes, { initialEntries: ["/cooks/c1"] });
  const page = render(
    <FocusInput.Provider value={input}>
      <App api={api} router={router} />
    </FocusInput.Provider>,
  );
  await region("Now");
  const say = (text: string) => {
    const event = input.capture(text);
    act(() => {
      input.send(event);
    });
    return event;
  };
  return { input, posted, requests, say, router, page };
}

test("Cook keeps its touch controls without an input provider", async () => {
  const { fake, posted } = apiFor();
  const { user } = renderAt("/cooks/c1", fake);
  await region("Now");
  expect(screen.queryByRole("region", { name: "Voice commands" })).toBeNull();
  await user.click(button("Next"));
  await waitFor(() => {
    expect(posted).toEqual([{ type: "step-done", node: "mix" }]);
  });
});

test("the recognition source gets a screen token without Cook or step identifiers", async () => {
  const cook = await openCook();
  const event = cook.input.capture("next");
  expect(event.screen).toBeDefined();
  expect(String(event.screen)).not.toContain("c1");
  expect(String(event.screen)).not.toContain("mix");
});

test("real Next completes hands-on work and starts passive work exactly once", async () => {
  const cook = await openCook();
  const first = cook.say("next step");
  expect(status()).toContain("next step");
  await waitFor(() => {
    expect(screen.getByRole("region", { name: "Now" }).textContent).toContain("Bake.");
  });
  act(() => {
    cook.input.send({ ...first });
  });
  expect(cook.posted).toHaveLength(1);
  cook.say("next");
  expect((await region("Running")).textContent).toContain("Bake.");
  expect(cook.posted).toEqual([
    { type: "step-done", node: "mix" },
    { type: "step-start", node: "bake" },
  ]);
});

test("real timer actions send only Cook events and leave touch controls available", async () => {
  const cook = await openCook();
  cook.say("start timer");
  const timers = await region("Timers");
  expect(within(timers).getByRole("button", { name: "Stop" })).toBeDefined();
  expect(button("Next")).toBeDefined();
  cook.say("stop timer");
  await waitFor(() => {
    expect(screen.queryByRole("region", { name: "Timers" })).toBeNull();
  });
  expect(cook.posted).toEqual([
    { type: "timer-start", node: "mix" },
    { type: "timer-stop", node: "mix" },
  ]);
  expect(cook.requests.filter((request) => request.startsWith("POST "))).toEqual([
    "POST /api/v1/cooks/c1/events",
    "POST /api/v1/cooks/c1/events",
  ]);
});

test("multiple eligible starts require a choice unless the current timer is named", async () => {
  const cook = await openCook([recorded("step-start", "bake")]);
  cook.say("start timer");
  expect(button(/Start timer — Bake/)).toBeDefined();
  expect(button(/Start timer — Mix/)).toBeDefined();
  expect(cook.posted).toEqual([]);
  cook.say("cancel");
  cook.say("start current timer");
  await region("Timers");
  expect(cook.posted).toEqual([{ type: "timer-start", node: "mix" }]);
});

test("spoken timer numbers follow the displayed start and stop choices", async () => {
  const cook = await openCook([recorded("step-start", "bake")]);
  cook.say("start timer");
  expect(button("1. Start timer — Mix. (mix)")).toBeDefined();
  expect(button("2. Start timer — Bake. (bake)")).toBeDefined();
  expect(screen.getByText(/Say “timer one”/)).toBeDefined();
  cook.say("  TIMER   TWO! ");
  await region("Timers");
  expect(cook.posted).toEqual([{ type: "timer-start", node: "bake" }]);
  cook.say("start timer");
  await waitFor(() => {
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(2);
  });
  cook.say("stop timer");
  // Running timers follow start order, even when the current step came first in the start choices.
  expect(button("1. Stop timer — Bake. (bake)")).toBeDefined();
  expect(button("2. Stop timer — Mix. (mix)")).toBeDefined();
  cook.say("timer 1");
  await waitFor(() => {
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
  });
  expect(cook.posted).toEqual([
    { type: "timer-start", node: "bake" },
    { type: "timer-start", node: "mix" },
    { type: "timer-stop", node: "bake" },
  ]);
});

test("multiple running timers stay unchanged until one is selected", async () => {
  const cook = await openCook([recorded("timer-start", "mix"), recorded("timer-start", "bake")]);
  const event = cook.say("stop timer");
  expect(cook.posted).toEqual([]);
  expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(2);
  fireEvent.click(button(/Stop timer — Bake/));
  await waitFor(() => {
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
  });
  act(() => {
    cook.input.send(event);
  });
  expect(cook.posted).toEqual([{ type: "timer-stop", node: "bake" }]);
});

test("leaving the Cook tab dismisses timer choices without stopping timers or disabling touch", async () => {
  const cook = await openCook([recorded("timer-start", "mix"), recorded("timer-start", "bake")]);
  cook.say("stop timer");
  expect(screen.getByText("Which timer?")).toBeDefined();
  const answer = cook.input.capture("timer two");
  visibility("hidden");
  visibility("visible");
  act(() => {
    cook.input.send(answer);
  });
  expect(screen.queryByRole("region", { name: "Voice commands" })).toBeNull();
  expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(2);
  expect(cook.posted).toEqual([]);
  fireEvent.click(button("Next"));
  await waitFor(() => {
    expect(cook.posted).toEqual([{ type: "step-done", node: "mix" }]);
  });
});

test("touch navigation makes a captured command stale", async () => {
  const cook = await openCook();
  const delayed = cook.input.capture("start timer");
  fireEvent.click(button("Next"));
  await waitFor(() => {
    expect(screen.getByRole("region", { name: "Now" }).textContent).toContain("Bake.");
  });
  act(() => {
    cook.input.send(delayed);
  });
  expect(cook.posted).toEqual([{ type: "step-done", node: "mix" }]);
});

test("a completed Cook has no current step to advance", async () => {
  const cook = await openCook(["mix", "bake", "cool"].map((node) => recorded("step-done", node)));
  cook.say("next");
  expect(status()).toContain("No current step");
  cook.say("start timer");
  expect(status()).toContain("No matching timer");
  expect(cook.posted).toEqual([]);
});
