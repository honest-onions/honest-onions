// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { Schemas } from "../src/api/client.ts";
import { json, renderAt, type FakeApi } from "./render.tsx";

const cook = {
  id: "c1",
  title: "Soup",
  serveBy: "2026-12-29T18:00:00.000Z",
  version: "sha-256:one",
  amounts: {},
  choose: {},
  timeline: { tasks: [], issues: [] },
  events: [],
  steps: [],
};
const agenda = "/agenda?from=2026-12-29&to=2026-12-29";
const get = "GET /api/v1/cooks/c1/batches";
const put = "PUT /api/v1/cooks/c1/batches";
const grocery = "POST /api/v1/grocery/from-cook";
const operation = {
  path: "soup/pack",
  text: "Pack the soup.",
  slot: "box",
  sources: [{ from: "stock", name: "Stock", amount: "2½ L" }],
  items: [
    { row: 1, unit: 0, name: "Box" },
    { row: 1, unit: 1, name: "Box" },
    { row: 2, unit: 0, name: "Box" },
  ],
  assignments: [],
  issues: ["Choose a scaled input."],
};
const empty: Schemas["CookBatches"] = { revision: null, confirmed: true, operations: [operation] };
const assignments = [
  { batch: 1, row: 1, unit: 0, usableCapacity: "1 L" },
  { batch: 2, row: 1, unit: 1, usableCapacity: "1000 mL" },
  { batch: 3, row: 1, unit: 0, usableCapacity: "1 L" },
];
const planned = {
  ...operation,
  from: "stock",
  assignments,
  issues: [],
  plan: {
    demand: "5/2 L",
    batches: "3",
    rounds: "2",
    consumables: [{ product: "liner", name: "Box liner", qty: "3 {liner}" }],
  },
};
const saved: Schemas["CookBatches"] = { ...empty, revision: "saved", operations: [planned] };

const button = (name: string) => screen.getByRole("button", { name });
const select = (name: string) => screen.getByRole<HTMLSelectElement>("combobox", { name });
const fill = (batch: number) => screen.getByLabelText<HTMLInputElement>(`Usable fill limit for batch ${batch}`);

function setup(load: () => Response | Promise<Response>, save: () => Response | Promise<Response>, path = "/cooks/c1") {
  const writes: unknown[] = [];
  const view = renderAt(path, {
    "GET /api/v1/cooks": () => json({ cooks: [cook] }),
    "GET /api/v1/cooks/c1": () => json(cook),
    "GET /api/v1/cooks/c2": () => json({ ...cook, id: "c2", title: "Stew" }),
    [get]: load,
    [put]: async (request) => {
      writes.push(await request.json());
      return save();
    },
    [grocery]: () => json({ ids: ["one"] }, 201),
  });
  const open = async () => view.user.click(await screen.findByRole("button", { name: "Plan batches for Soup" }));
  return { ...view, open, writes };
}

test("the agenda saves explicit items and limits for each batch before adding groceries separately", async () => {
  const pending = Promise.withResolvers<Response>();
  const { user, open, writes, requests } = setup(
    () => json(empty),
    () => pending.promise,
    agenda,
  );
  await screen.findByText("Soup");
  expect(requests).not.toContain(get);
  await open();
  await screen.findByText("Choose a scaled input.");
  expect(screen.getByText(/Pack the soup/)).toBeTruthy();
  const source = select("Scaled input");
  expect(source.value).toBe("");
  await user.selectOptions(source, screen.getByRole("option", { name: /Stock.*2½ L/ }));
  expect(select("Add batch 1").value).toBe("");
  expect(screen.getByRole("option", { name: "Box (row 3, unit 1)" })).toBeTruthy();
  for (const { batch, unit, usableCapacity } of assignments) {
    const add = select(`Add batch ${batch}`);
    await user.selectOptions(add, within(add).getByRole("option", { name: `Box (row 2, unit ${unit + 1})` }));
    expect(fill(batch).value).toBe("");
    fireEvent.change(fill(batch), { target: { value: usableCapacity } });
  }
  expect(writes).toEqual([]);
  await user.click(button("Save batches"));
  await waitFor(() => {
    expect(writes).toEqual([
      {
        expected: null,
        operations: [{ path: "soup/pack", slot: "box", from: "stock", assignments }],
      },
    ]);
  });
  await user.click(button("Save batches"));
  expect(requests.filter((request) => request === put)).toHaveLength(1);
  expect(screen.queryByRole("button", { name: /Add to grocery/ })).toBeNull();
  pending.resolve(json(saved));
  await screen.findByText(/3 batches.*2 rounds minimum/);
  expect(screen.getByText(/2½ l.*3 batches/)).toBeTruthy();
  expect(screen.getByText(/Box liner.*3 liners/)).toBeTruthy();
  await user.click(button("Close batches"));
  expect(requests.filter((request) => !request.startsWith("GET "))).toEqual([put]);
  await user.click(button("Add to grocery list for Soup"));
  await screen.findByText("Added to your grocery list.");
  expect(requests.filter((request) => !request.startsWith("GET "))).toEqual([put, grocery]);
});

test("a Cook saves unknown fill limits without guessing, clears a source and uses each returned revision", async () => {
  const issue = "Need a usable fill limit for each batch.";
  const missing = [
    { batch: 1, row: 2, unit: 0 },
    { batch: 2, row: 1, unit: 0 },
  ];
  let saves = 0;
  const { user, writes, open } = setup(
    () => json(saved),
    () =>
      ++saves === 1
        ? json({
            ...saved,
            revision: "next",
            operations: [{ ...operation, from: "stock", assignments: missing, issues: [issue] }],
          })
        : json({ ...empty, revision: "clear" }),
  );
  await open();
  await screen.findByText(/3 batches/);
  expect(fill(1).value).toBe("1 L");
  await user.selectOptions(
    select("Item for batch 1"),
    within(select("Item for batch 1")).getByRole("option", { name: /row 3/ }),
  );
  expect(fill(1).value).toBe("");
  expect(screen.queryByText(/3 batches/)).toBeNull();
  await user.click(button("Remove batch 2"));
  expect(fill(2).value).toBe("1 L");
  fireEvent.change(fill(2), { target: { value: "0.5 L" } });
  expect(fill(2).getAttribute("aria-invalid")).toBe("true");
  await user.click(button("Save batches"));
  expect(writes).toEqual([]);
  await user.clear(fill(2));
  await user.click(button("Save batches"));
  await screen.findByText(issue);
  expect(screen.queryByText(/Box liner/)).toBeNull();
  await user.selectOptions(select("Scaled input"), "");
  expect(screen.queryByRole("textbox")).toBeNull();
  await user.click(button("Save batches"));
  await screen.findByText("Choose a scaled input.");
  expect(writes).toEqual([
    { expected: "saved", operations: [{ path: "soup/pack", slot: "box", from: "stock", assignments: missing }] },
    { expected: "next", operations: [] },
  ]);
});

test("changing a source resets its assignments and leaves the other operation and slot alone", async () => {
  const other = { from: "gravy", name: "Gravy", amount: null };
  const operations = [
    { ...planned, sources: [...planned.sources, other] },
    { ...planned, slot: "bag" },
    { ...planned, path: "second/pack" },
  ];
  const { user, writes, open } = setup(
    () => json({ ...saved, operations }),
    () => json({}, 422),
  );
  await open();
  const field = (await screen.findAllByRole("combobox", { name: "Scaled input" }))[0]!;
  await user.selectOptions(field, within(field).getByRole("option", { name: "Gravy · amount unknown" }));
  expect(screen.getAllByText(/3 batches/)).toHaveLength(2);
  await user.click(button("Save batches"));
  expect((await screen.findByRole("alert")).textContent).toContain("Check");
  expect(field).toHaveProperty("value", "gravy");
  expect(writes).toEqual([
    {
      expected: "saved",
      operations: [
        { path: "soup/pack", slot: "box", from: "gravy", assignments: [] },
        { path: "soup/pack", slot: "bag", from: "stock", assignments },
        { path: "second/pack", slot: "box", from: "stock", assignments },
      ],
    },
  ]);
});

test("a conflict keeps the draft for review and reopening reads the latest saved assignments", async () => {
  let latest = saved;
  const { open, user, writes } = setup(
    () => json(latest),
    () => json({}, 409),
  );
  await open();
  await screen.findByText(/3 batches/);
  fireEvent.change(fill(1), { target: { value: "1/2 L" } });
  await user.click(button("Save batches"));
  expect((await screen.findByRole("alert")).textContent).toMatch(/assignments changed/);
  expect(fill(1).value).toBe("1/2 L");
  await user.click(button("Save batches"));
  latest = { ...empty, revision: "newer" };
  await user.click(button("Discard changes"));
  await open();
  await screen.findByText("Choose a scaled input.");
  expect(select("Scaled input").value).toBe("");
  expect(writes).toHaveLength(1);
});

test("an unconfirmed kitchen cannot supply equipment, and an empty response needs no editor", async () => {
  let read = { ...empty, confirmed: false };
  const { open, user, writes } = setup(
    () => json(read),
    () => json({}, 500),
  );
  await open();
  await screen.findByText(/without a confirmed kitchen/);
  expect(screen.queryByRole("combobox")).toBeNull();
  await user.click(button("Close batches"));
  read = { ...read, operations: [] };
  await open();
  await screen.findByText(/no per-batch supplies/);
  expect(screen.queryByRole("button", { name: "Save batches" })).toBeNull();
  expect(writes).toEqual([]);
});

test("a disappeared Cook or account change removes private edits and equipment", async () => {
  const { open, user } = setup(
    () => json(saved),
    () => json({}, 404),
  );
  await open();
  await screen.findByText(/3 batches/);
  await user.click(button("Remove batch 2"));
  await user.click(button("Save batches"));
  expect((await screen.findByRole("alert")).textContent).toContain("account changed");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("option")).toBeNull();
  expect(screen.queryByText(/Pack the soup/)).toBeNull();
});

test("a late save never replaces another Cook’s plan after navigation", async () => {
  const pending = Promise.withResolvers<Response>();
  const { open, user, router, writes } = setup(
    () => json(saved),
    () => pending.promise,
  );
  await open();
  await screen.findByText(/3 batches/);
  await user.click(button("Remove batch 2"));
  await user.click(button("Save batches"));
  await waitFor(() => {
    expect(writes).toHaveLength(1);
  });
  await act(() => router.navigate("/cooks/c2"));
  await screen.findByRole("button", { name: "Plan batches for Stew" });
  await act(async () => {
    pending.resolve(json(saved));
    await pending.promise;
  });
  expect(screen.queryByText(/Pack the soup/)).toBeNull();
  expect(screen.queryByText(/Batch assignments saved/)).toBeNull();
});

test("reopening drops an earlier reply and explains when the confirmed kitchen has no matching items", async () => {
  const pending = Promise.withResolvers<Response>();
  let current = pending.promise;
  const { open, user, writes } = setup(
    () => current,
    () => json({}, 500),
  );
  await open();
  await user.click(button("Close batches"));
  current = Promise.resolve(json({ ...empty, operations: [{ ...operation, items: [] }] }));
  await open();
  await screen.findByText(/no matching items/);
  await act(async () => {
    pending.resolve(json(saved));
    await pending.promise;
  });
  await user.selectOptions(select("Scaled input"), "stock");
  expect(screen.queryByRole("combobox", { name: "Add batch 1" })).toBeNull();
  expect(screen.queryByText(/Box liner/)).toBeNull();
  expect(writes).toEqual([]);
});

test("a failed load never offers an editable fallback, and zero demand needs no assignments", async () => {
  let read = json({}, 500);
  const { open, user, writes } = setup(
    () => read,
    () => json({}, 500),
  );
  await open();
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn't load batches");
  expect(screen.queryByRole("button", { name: "Save batches" })).toBeNull();
  await user.click(button("Close batches"));
  read = json({
    ...empty,
    operations: [
      { ...operation, from: "stock", issues: [], sources: [{ from: "stock", name: "Stock", amount: "0 l" }] },
    ],
  });
  await open();
  await screen.findByText("No batches needed.");
  expect(screen.queryByText(/minimum/)).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Add batch 1" })).toBeNull();
  expect(writes).toEqual([]);
});

test("a restored browser visit leaves the previous account’s choices behind", async () => {
  let read = saved;
  const { open, writes } = setup(
    () => json(read),
    () => json({}, 500),
  );
  await open();
  await screen.findByText(/3 batches/);
  fireEvent.change(fill(1), { target: { value: "1/2 L" } });
  act(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  expect(screen.queryByRole("textbox")).toBeNull();
  read = empty;
  await open();
  await screen.findByText("Choose a scaled input.");
  expect(writes).toEqual([]);
});

const getStew = "GET /api/v1/cooks/c2/batches";
const putStew = "PUT /api/v1/cooks/c2/batches";

function twoMeals(extra: FakeApi) {
  const view = renderAt(agenda, {
    "GET /api/v1/cooks": () => json({ cooks: [cook, { ...cook, id: "c2", title: "Stew" }] }),
    [get]: () => json(saved),
    [getStew]: () => json(saved),
    ...extra,
  });
  async function edit(title: string) {
    await view.user.click(await screen.findByRole("button", { name: `Plan batches for ${title}` }));
    const panel = within(screen.getByRole("region", { name: `Batch assignments for ${title}` }));
    fireEvent.change(await panel.findByLabelText("Usable fill limit for batch 1"), { target: { value: "2 L" } });
    return panel;
  }
  return { ...view, edit };
}

test("losing access while saving one meal removes every open editor on the agenda", async () => {
  const { edit, user, requests } = twoMeals({ [put]: () => json({}, 401) });
  const soup = await edit("Soup");
  const stew = await edit("Stew");
  const old = stew.getByLabelText<HTMLInputElement>("Usable fill limit for batch 1").form!;
  await user.click(soup.getByText("Save batches"));
  await soup.findByText(/account changed/);
  expect(screen.queryAllByRole("textbox")).toHaveLength(0);
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  fireEvent.submit(old);
  expect(requests.filter((key) => key.startsWith("PUT"))).toEqual([put]);
});

test("a sibling save rejection aborts an agenda read and a late reply cannot reveal equipment", async () => {
  const pending = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  const { edit, user } = twoMeals({
    [put]: () => json({}, 401),
    [getStew]: (request) => {
      signal = request.signal;
      return pending.promise;
    },
  });
  const soup = await edit("Soup");
  await user.click(button("Plan batches for Stew"));
  await waitFor(() => {
    expect(signal?.aborted).toBe(false);
  });
  await user.click(soup.getByText("Save batches"));
  await soup.findByText(/account changed/);
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    pending.resolve(json(saved));
    await pending.promise;
  });
  expect(screen.queryAllByRole("option")).toHaveLength(0);
});

test("a forbidden batch read aborts another meal's pending save and drops its late result", async () => {
  const pending = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  const { edit, user } = twoMeals({
    [get]: () => json({}, 403),
    [putStew]: (request) => {
      signal = request.signal;
      return pending.promise;
    },
  });
  const stew = await edit("Stew");
  await user.click(stew.getByText("Save batches"));
  await waitFor(() => {
    expect(signal?.aborted).toBe(false);
  });
  await user.click(button("Plan batches for Soup"));
  await stew.findByText(/account changed/);
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    pending.resolve(json(saved));
    await pending.promise;
  });
  expect(screen.queryAllByRole("textbox")).toHaveLength(0);
  expect(screen.queryByText(/Batch assignments saved/)).toBeNull();
});

test("an account rejection while adding groceries stops edits on the other meal", async () => {
  const { edit, user } = twoMeals({ [grocery]: () => json({}, 403) });
  const soup = await edit("Soup");
  await user.click(button("Add to grocery list for Stew"));
  await soup.findByText(/account changed/);
  expect(button("Plan batches for Stew")).toHaveProperty("disabled", true);
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("a Cook refresh that loses access removes private assignments while transient failures keep edits", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let status = 200;
    renderAt("/cooks/c1", {
      "GET /api/v1/cooks/c1": () => json(cook, status),
      [get]: () => json(saved),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Plan batches for Soup" }));
    await screen.findByText(/3 batches/);
    fireEvent.change(fill(1), { target: { value: "2 L" } });
    status = 500;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fill(1).value).toBe("2 L");
    status = 401;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("account changed");
  } finally {
    vi.useRealTimers();
  }
});

test.each(["/cooks/c1", agenda])(
  "leaving %s and returning before React commits discards the old visit",
  async (path) => {
    const pending = Promise.withResolvers<Response>();
    const { open, user, router, writes } = setup(
      () => json(saved),
      () => pending.promise,
      path,
    );
    await open();
    await screen.findByText(/3 batches/);
    fireEvent.change(fill(1), { target: { value: "2 L" } });
    await user.click(button("Save batches"));
    await waitFor(() => {
      expect(writes).toHaveLength(1);
    });
    await act(async () => {
      await router.navigate("/sign-in");
      await router.navigate(path);
    });
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    await open();
    await screen.findByText(/3 batches/);
    await act(async () => {
      pending.resolve(json({}, 401));
      await pending.promise;
    });
    expect(fill(1).value).toBe("1 L");
  },
);
