// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { buildLibrary, expand } from "@honestonions/engines/core";
import { schedule, type ScheduleOptions } from "@honestonions/engines/schedule";
import { FORMAT, Implementation, localReferenceId } from "@honestonions/recipe-schema";
import {
  previewSharedCook,
  SharedCookFocus,
  type SharedCookEvent,
  type SharedTimeline,
} from "../src/ui/shared-cook-focus.tsx";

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
  expect(mine().getByText("Ready")).toBeDefined();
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

function cook(shared = true, move = false) {
  const impl = Implementation.parse({
    id: "tea",
    produces: [{ port: "out", product: localReferenceId("p", "tea") }],
    params: {},
    nodes: [
      {
        id: "mix",
        kind: "op",
        technique: localReferenceId("t", "mix"),
        text: "Mix the tea.",
        ...(move && { place: "counter" }),
        time: { attention: "active", duration: "1 min" },
      },
      {
        id: "serve",
        kind: "op",
        technique: localReferenceId("t", "serve"),
        text: "Pour the tea.",
        ...(move && { place: "stove" }),
        in: ["mix"],
        ...(shared && { role: "guest" }),
        time: { attention: "active", duration: "1 min" },
      },
    ],
    outputs: { out: { from: "serve" } },
  });
  const library = buildLibrary([{ format: FORMAT, implementations: [impl] }]);
  const expansion = expand(library, impl.id);
  const options: ScheduleOptions = shared
    ? {
        ...(move && {
          stations: {
            stations: ["counter", "stove"].map((id) => ({ id, equipment: [] })),
            move: "30 s",
            wash: "0 s",
            rawProducts: [],
            tetheredTechniques: [],
          },
        }),
        service: {
          places: new Map([
            ["counter", "counter"],
            ["stove", "stove"],
          ]),
          people: {
            assigned: new Map([
              ["mix", "prep"],
              ["move@stove", "prep"],
              ["serve", "finish"],
            ]),
            roles: new Map([["finish", ["guest"]]]),
            available: new Map([
              ["prep", []],
              ["finish", [[-60, 0]]],
            ]),
          },
        },
      }
    : {};
  return {
    ...scope,
    serveBy: at(120),
    people: shared ? timeline.people : timeline.people.slice(0, 1),
    library,
    expansion,
    options,
    timeline: schedule(expansion, library, options),
  };
}

test("starting one drink leaves the other participant's simultaneous work on time", () => {
  const drinks = ["tea", "juice"];
  const impl = Implementation.parse({
    id: "drinks",
    produces: drinks.map((port) => ({ port, product: localReferenceId("p", port) })),
    params: {},
    nodes: drinks.map((id) => ({
      id,
      kind: "op",
      technique: localReferenceId("t", "mix"),
      text: `Mix the ${id}.`,
      time: { attention: "active", duration: "1 min" },
    })),
    outputs: { tea: { from: "tea" }, juice: { from: "juice" } },
  });
  const library = buildLibrary([{ format: FORMAT, implementations: [impl] }]);
  const expansion = expand(library, impl.id);
  const people = {
    assigned: new Map([
      ["tea", "prep"],
      ["juice", "finish"],
    ]),
    available: new Map(timeline.people.map(({ id }) => [id, [[-60, 0]] as const])),
  };
  const original = schedule(expansion, library);
  const plan = {
    ...scope,
    library,
    expansion,
    serveBy: at(60),
    options: { service: { people } },
    people: timeline.people,
    timeline: { ...original, tasks: original.tasks.map((step) => ({ ...step, start: -60, end: 0 })) },
  };
  const view = previewSharedCook(plan, [{ ...timer, node: "tea" }], Date.parse(at(0)));
  expect(view.timeline.issues).toEqual([]);
  expect(view.timeline.tasks).toMatchObject([
    { node: "juice", personId: "finish", start: -60, end: 0 },
    { node: "tea", personId: "prep", start: -60, end: 0 },
  ]);
  const { rerender } = render(<SharedCookFocus {...view} viewer={prep} />);
  expect(mine().getByText("In progress")).toBeDefined();
  rerender(<SharedCookFocus {...view} viewer={finish} />);
  expect(mine().getByText(/Mix the juice/)).toBeDefined();
  expect(mine().getByText("Ready")).toBeDefined();
});

test("a late handoff replans both participants' steps and checks the server's availability", () => {
  const plan = cook();
  const start: SharedCookEvent = { ...prep, id: "s", type: "step-start", at: at(0), node: "mix" };
  const mixed = { ...done, node: "mix" };
  const poured = { ...done, ...finish, id: "p", node: "serve", at: at(135) };
  const events = [
    { ...mixed, ...finish, at: at(1) },
    { ...mixed, householdId: "elsewhere", at: at(2) },
    { ...start, cookId: "another-run", at: at(-50) },
    poured,
    mixed,
    start,
    mixed,
  ];
  const view = (seconds: number) => previewSharedCook(plan, events, Date.parse(at(seconds)));
  const initial = view(0);
  expect(initial.timeline.issues).toEqual([]);
  const { rerender } = render(<SharedCookFocus {...initial} viewer={prep} />);
  expect(mine().getByText("In progress")).toBeDefined();
  expect(mine().queryByText(/Pour the tea/)).toBeNull();
  rerender(<SharedCookFocus {...view(70)} viewer={finish} />);
  expect(mine().getByText(/Late handoff.*Waiting for Blue to finish “Mix the tea/)).toBeDefined();
  expect(screen.getByRole("status").textContent).toBe("0 of 2 steps complete");

  const late = view(75);
  expect(late.timeline.tasks).toMatchObject([
    { node: "mix", personId: "prep", start: -120, end: -45 },
    {
      node: "serve",
      personId: "finish",
      start: -45,
      end: 15,
      prerequisites: ["mix"],
      assignment: { person: "finish", unavailable: true },
    },
  ]);
  expect(plan.timeline.tasks[1]).toMatchObject({ start: -60, end: 0, assignment: { person: "finish" } });
  rerender(<SharedCookFocus {...late} viewer={finish} />);
  expect(mine().getByText(/Pour the tea.*Green is unavailable/)).toBeDefined();
  expect(mine().getByText("Outside your availability")).toBeDefined();
  expect(screen.getByRole("list", { name: "Schedule issues" }).textContent).toContain("ends 15 s after serving");
  expect(late.timeline.issues.filter((issue) => issue.includes("after serving"))).toHaveLength(1);
  expect(screen.getByRole("status").textContent).toBe("1 of 2 steps complete");
  rerender(<SharedCookFocus {...view(135)} viewer={prep} />);
  expect(screen.getByRole("status").textContent).toBe("2 of 2 steps complete");
  rerender(<SharedCookFocus {...late} viewer={{ ...finish, householdId: "other" }} />);
  expect(screen.queryByText(/unavailable|after serving/i)?.textContent).toBe("Cook unavailable.");
});

test("a shared timer starts the planned step but cannot complete the other person's handoff", () => {
  const plan = cook();
  const started = { ...timer, ...finish, node: "mix", at: at(10) };
  const view = previewSharedCook(plan, [started, started], Date.parse(at(20)));
  expect(view.timeline.tasks).toMatchObject([
    { node: "mix", start: -110, end: -50 },
    { node: "serve", start: -50 },
  ]);
  const { rerender } = render(<SharedCookFocus {...view} viewer={prep} />);
  expect(mine().getByText("In progress")).toBeDefined();
  rerender(<SharedCookFocus {...view} viewer={finish} />);
  expect(screen.getByRole("timer").textContent).toBe("0:50 left");
  expect(mine().getByText(/Waiting for Blue/)).toBeDefined();
});

test("a missing role binding never grants the requested person a step or progress", () => {
  const plan = cook();
  const people = plan.options.service?.people;
  if (!people) throw new Error("Missing test roster");
  const options = { service: { people: { ...people, roles: new Map() } } };
  const unbound = { ...plan, options, timeline: schedule(plan.expansion, plan.library, options) };
  const view = previewSharedCook(unbound, [{ ...done, ...finish, node: "serve" }], Date.parse(at(75)));
  expect(view.timeline.tasks.find((item) => item.node === "serve")?.personId).toBeUndefined();
  expect(view.events).toEqual([]);
  render(<SharedCookFocus {...view} viewer={finish} />);
  expect(mine().queryByText(/Pour the tea/)).toBeNull();
  expect(screen.getByRole("list", { name: "Schedule issues" }).textContent).toContain("does not have role guest");
});

function reassignedServe() {
  const plan = cook();
  const people = plan.options.service?.people;
  if (!people) throw new Error("Missing test roster");
  const options: ScheduleOptions = {
    service: {
      people: {
        ...people,
        assigned: new Map(people.assigned).set("serve", "prep"),
        roles: new Map([["prep", ["guest"]]]),
      },
    },
  };
  return { ...plan, options };
}

test("a stale assignment cannot consume the current owner's event or move the plan", () => {
  const plan = reassignedServe();
  const mixed = { ...done, node: "mix", at: at(60) };
  const poured = { ...done, node: "serve", id: "poured", at: at(120) };
  const stale = { ...poured, ...finish, at: at(70) };
  const view = previewSharedCook(plan, [mixed, stale, poured], Date.parse(at(120)));
  expect(view.events).toEqual([mixed, poured]);
  expect(view.timeline.tasks).toMatchObject([
    { node: "mix", personId: "prep", start: -120, end: -60 },
    { node: "serve", personId: "prep", start: -60, end: 0 },
  ]);
  expect(view.timeline.issues).toEqual([]);
  const { rerender } = render(<SharedCookFocus {...view} viewer={prep} />);
  expect(mine().getByText("Your steps are complete.")).toBeDefined();
  rerender(<SharedCookFocus {...view} viewer={finish} />);
  expect(screen.getByRole("status").textContent).toBe("2 of 2 steps complete");
});

test("a missing prerequisite keeps the planned times and refreshes the owner's name and event binding", () => {
  const plan = reassignedServe();
  const timeline = { ...plan.timeline, tasks: plan.timeline.tasks.filter((item) => item.node !== "mix") };
  const started: SharedCookEvent = { ...prep, node: "serve", type: "step-start", id: "serve", at: at(65) };
  const view = previewSharedCook({ ...plan, timeline }, [{ ...started, ...finish }, started], Date.parse(at(70)));
  expect(view.events).toEqual([started]);
  expect(view.timeline.issues).toContain("mix: missing task");
  expect(view.timeline.tasks).toMatchObject([
    { node: "serve", start: -60, end: 0, personId: "prep", assignment: { person: "prep" }, prerequisites: ["mix"] },
  ]);
  expect(timeline.tasks[0]?.assignment).toEqual({ person: "finish" });
  render(<SharedCookFocus {...view} viewer={prep} />);
  expect(mine().getByText(/Pour the tea.*Assigned to Blue/)).toBeDefined();
  expect(mine().getByText(/Waiting for an unavailable step/)).toBeDefined();
});

test.each([
  { former: undefined, stale: "serve: no person assigned for role guest" },
  { former: "stranger", stale: "serve: unknown person stranger" },
  { former: "prep", stale: "serve: prep does not have role guest" },
])("an incomplete plan clears a resolved binding warning ($stale) and keeps unrelated issues", ({ former, stale }) => {
  const plan = cook();
  const people = plan.options.service?.people;
  if (!people) throw new Error("Missing test roster");
  const serveBy = { missing: -60 };
  const items = new Map([["kettle", { type: "kettle", uses: new Map([["serve", { requires: { water: "hot" } }]]) }]]);
  const previous = schedule(plan.expansion, plan.library, {
    serveBy,
    items,
    ...(former && { service: { people: { ...people, assigned: new Map(people.assigned).set("serve", former) } } }),
  });
  const deadline = 'serve-by: no output "missing"';
  const kettle = "serve: kettle needs water=hot";
  expect(previous.issues).toEqual([deadline, stale, kettle]);
  const timeline = { ...previous, tasks: previous.tasks.filter((item) => item.node !== "mix") };
  const view = previewSharedCook(
    { ...plan, options: { ...plan.options, serveBy, items }, timeline },
    [],
    Date.parse(at(70)),
  );
  expect(view.timeline.tasks[0]?.assignment).toEqual({ person: "finish" });
  expect(view.timeline.issues).toEqual([deadline, kettle, "mix: missing task"]);
});

test("a stale role binding cannot start work through a shared timer", () => {
  const plan = cook();
  const people = plan.options.service?.people;
  if (!people) throw new Error("Missing test roster");
  const options = { service: { people: { ...people, roles: new Map() } } };
  const events = [
    { ...timer, node: "serve" },
    { ...done, ...finish, node: "serve" },
  ];
  const view = previewSharedCook({ ...plan, options }, events, Date.parse(at(75)));
  expect(view.events).toEqual([]);
  expect(view.timeline.tasks.find((item) => item.node === "serve")?.personId).toBeUndefined();
  render(<SharedCookFocus {...view} viewer={prep} />);
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("0 of 2 steps complete");
});

test("a solo Cook needs no service roster and retains the same schedule for on-time progress", () => {
  const plan = cook(false);
  const view = previewSharedCook(plan, [{ ...done, node: "mix", at: at(60) }], Date.parse(at(60)));
  expect(view.timeline.tasks).toMatchObject(plan.timeline.tasks);
  expect(view.timeline.issues).toEqual([]);
  render(<SharedCookFocus {...view} viewer={prep} />);
  expect(mine().getByText("Pour the tea.")).toBeDefined();
  expect(mine().getByText("Ready")).toBeDefined();
  expect(screen.getByRole("status").textContent).toBe("1 of 2 steps complete");
});

test("ordinary tasks outside their owner's windows are not ready", () => {
  const plan = cook();
  const people = plan.options.service?.people;
  if (!people) throw new Error("Missing test roster");
  const options = { service: { people: { ...people, available: new Map(people.available).set("prep", [[-60, 0]]) } } };
  const view = previewSharedCook({ ...plan, options }, [], Date.parse(at(0)));
  render(<SharedCookFocus {...view} viewer={prep} />);
  expect(mine().queryByText("Ready")).toBeNull();
  expect(mine().getByText("Outside your availability")).toBeDefined();
});

test("a recorded move retains its timer and progress across the shared replan", () => {
  const plan = cook(true, true);
  const node = "move@stove";
  expect(plan.timeline.tasks.map((task) => task.node)).toEqual(["mix", node, "serve"]);
  const events: SharedCookEvent[] = [
    { ...done, node: "mix", at: at(30) },
    { ...timer, node, at: at(30) },
    { ...done, node, id: "walked", at: at(60) },
  ];
  const current = previewSharedCook(plan, events, Date.parse(at(40)));
  const { rerender } = render(<SharedCookFocus {...current} viewer={prep} />);
  expect(screen.getByRole("timer").textContent).toBe("0:20 left");
  expect(mine().getByText("In progress")).toBeDefined();
  rerender(<SharedCookFocus {...current} viewer={finish} />);
  expect(screen.getByRole("timer").textContent).toBe("0:20 left");
  expect(mine().getByText(/Waiting for Blue/)).toBeDefined();
  expect(current.timeline.tasks.find((task) => task.node === node)?.prerequisites).toEqual(["mix"]);
  const after = previewSharedCook(plan, events, Date.parse(at(60)));
  rerender(<SharedCookFocus {...after} viewer={finish} />);
  expect(screen.getByRole("status").textContent).toBe("2 of 3 steps complete");
});

test("the owner's availability warning follows a move through start and completion", () => {
  const plan = cook(true, true);
  const people = plan.options.service?.people;
  if (!people) throw new Error("Missing test roster");
  const roster = { ...people, available: new Map(people.available).set("prep", [[-150, -90]]) };
  const options = { ...plan.options, service: { ...plan.options.service, people: roster } };
  const events: SharedCookEvent[] = [
    { ...prep, id: "start", type: "step-start", node: "mix", at: at(-30) },
    { ...done, node: "mix", at: at(30) },
    { ...timer, node: "move@stove", at: at(30) },
    { ...done, node: "move@stove", id: "walked", at: at(60) },
  ];
  for (const second of [29, 40, 60]) {
    const view = previewSharedCook({ ...plan, options }, events, Date.parse(at(second)));
    expect(view.timeline.issues, `second ${String(second)}`).toContain(
      "prep: move@stove: needs the cook, but runs outside the availability windows",
    );
    expect(view.timeline.tasks.find((task) => task.node === "move@stove")?.assignment).toEqual({
      person: "prep",
      unavailable: true,
    });
  }
});

test("a recorded move overlapping the same person's mixing still overbooks that person", () => {
  const plan = cook(true, true);
  const events: SharedCookEvent[] = [
    { ...prep, id: "start", type: "step-start", node: "mix", at: at(-30) },
    { ...done, node: "mix", at: at(30) },
    { ...timer, node: "move@stove", at: at(20) },
    { ...done, node: "move@stove", id: "walked", at: at(50) },
  ];
  for (const second of [40, 50]) {
    const view = previewSharedCook(plan, events, Date.parse(at(second)));
    expect(view.timeline.issues).toContain("move@stove: over-books prep");
  }
});

test("a late walk delays the next person's handoff until the walk finishes", () => {
  const plan = cook(true, true);
  const events = [
    { ...done, node: "mix", at: at(30) },
    { ...timer, node: "move@stove", at: at(50) },
    { ...done, node: "move@stove", id: "walked", at: at(80) },
  ];
  const view = (second: number) => previewSharedCook(plan, events, Date.parse(at(second)));
  const walking = view(65);
  expect(walking.timeline.tasks).toMatchObject([
    { node: "mix", personId: "prep", end: -90 },
    { node: "move@stove", personId: "prep", start: -70, end: -40 },
    { node: "serve", personId: "finish", start: -40, end: 20 },
  ]);
  expect(walking.timeline.issues).toContain("serve: ends 20 s after serving");
  const { rerender } = render(<SharedCookFocus {...walking} viewer={finish} />);
  expect(mine().getByText(/Late handoff.*Waiting for Blue/)).toBeDefined();
  expect(screen.getByRole("timer").textContent).toBe("0:15 left");
  const walked = view(80);
  expect(walked.timeline.tasks).toEqual(walking.timeline.tasks);
  rerender(<SharedCookFocus {...walked} viewer={finish} />);
  expect(mine().getByText("Outside your availability")).toBeDefined();
  expect(screen.getByRole("status").textContent).toBe("2 of 3 steps complete");
});
