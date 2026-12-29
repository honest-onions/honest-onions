// @vitest-environment jsdom
import { localReferenceId } from "@honestonions/recipe-schema";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { json, renderAt } from "./render.tsx";

const product = (text: string, ...totals: string[]) => ({
  id: text[0],
  text,
  product: localReferenceId("p", text),
  totals,
  checked: false,
  recipes: ["pie", "toast"],
  unquantified: [],
});
const butter = product("butter", "2 sticks");
const flour = { ...product("flour", "500 g"), unquantified: ["for dusting"] };
const preview = "POST /api/v1/grocery/preview";
const check = () => screen.findByRole("button", { name: "Check pantry" });
const submit = () => screen.getByRole("button", { name: "Preview purchases" });
const amount = (name: string) => screen.getByLabelText<HTMLInputElement>(`${name} on hand`);

test("previews only entered stock once across recipes and keeps the grocery list intact", async () => {
  const posted: unknown[] = [];
  const items = [
    flour,
    butter,
    product("milk", "1 cup"),
    product("oil", "1 tbsp"),
    { ...product("salt"), unquantified: ["to taste"] },
    { ...product("eggs", "3 eggs"), checked: true },
    { ...product("apples"), product: null },
  ];
  const { user, requests } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items }),
    [preview]: async (request) => {
      posted.push(await request.json());
      return json({
        items: [
          { id: "b", totals: ["1 stick"], used: ["1 stick"], surplus: ["½ stick"], unquantified: [] },
          { id: "f", totals: [], used: ["500 g"], surplus: [], unquantified: ["for dusting"] },
          { id: "m", totals: ["1 cup"], used: [], surplus: [], unquantified: [] },
        ],
      });
    },
  });
  await user.click(await check());
  expect(screen.getAllByRole("textbox", { name: /on hand/ })).toHaveLength(4);
  fireEvent.change(amount("butter"), { target: { value: " 1/2 [cup_us] " } });
  fireEvent.change(amount("flour"), { target: { value: "250 g + 250 g" } });
  fireEvent.change(amount("milk"), { target: { value: "1 {bottle}" } });
  await user.click(submit());

  const result = within(await screen.findByRole("region", { name: "Shopping preview" }));
  expect(result.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
    expect.stringMatching(/butter.*Buy 1 stick.*From pantry — 1 stick.*Extra from purchase — ½ stick/),
    expect.stringMatching(/flour.*Pantry covers the measured amount.*Also needed — for dusting.*From pantry — 500 g/),
    expect.stringMatching(/milk.*Buy 1 cup.*No pantry stock applied/),
  ]);
  expect(posted).toEqual([
    {
      stock: [
        { id: "b", qty: "1/2 [cup_us]" },
        { id: "f", qty: "250 g + 250 g" },
        { id: "m", qty: "1 {bottle}" },
      ],
    },
  ]);
  expect(requests).toEqual(["GET /api/v1/me", "GET /api/v1/grocery", preview]);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "butter: 2 sticks" }).checked).toBe(false);
  await user.clear(amount("butter"));
  expect(screen.queryByRole("region", { name: "Shopping preview" })).toBeNull();
});

test("requests exact stock and lets the cook correct rejected entries", async () => {
  let status = 422;
  const { user, requests } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items: [flour] }),
    [preview]: () => json({ status }, status),
  });
  await user.click(await check());
  await user.click(submit());
  expect(screen.getByRole("alert").textContent).toMatch(/at least one/);
  for (const value of ["0.5 g", "10-20 g"]) {
    fireEvent.change(amount("flour"), { target: { value } });
    await user.click(submit());
    expect(screen.getByRole("alert").textContent).toMatch(/exact amount for flour/);
  }
  expect(requests).toEqual(["GET /api/v1/me", "GET /api/v1/grocery"]);
  fireEvent.change(amount("flour"), { target: { value: "250 g" } });
  await user.click(submit());
  expect((await screen.findByRole("alert")).textContent).toMatch(/Check the amounts/);
  expect(amount("flour").value).toBe("250 g");
  status = 404;
  await user.click(submit());
  await waitFor(() => {
    expect(screen.getByRole("alert").textContent).toMatch(/Reload the grocery list/);
  });
});

test("an edit cancels a pending preview and a changed household list clears the next one", async () => {
  const pending = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  let current = flour;
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items: [current] }),
    [preview]: (request) => {
      if (signal)
        return json({
          items: [{ id: "f", totals: ["250 g"], used: ["250 g"], surplus: [], unquantified: ["for dusting"] }],
        });
      signal = request.signal;
      return pending.promise;
    },
  });
  await user.click(await check());
  await user.type(amount("flour"), "25 g{Enter}");
  await waitFor(() => {
    expect(signal?.aborted).toBe(false);
  });
  fireEvent.change(amount("flour"), { target: { value: "250 g" } });
  expect(signal?.aborted).toBe(true);
  await user.click(submit());
  await screen.findByText("Buy 250 g");
  pending.resolve(json({ status: 500 }, 500));
  current = { ...flour, totals: ["800 g"] };
  fireEvent(window, new Event("focus"));
  await screen.findByRole("checkbox", { name: /flour: 800 g/ });
  expect(screen.queryByText("Buy 250 g")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(amount("flour").value).toBe("250 g");
});

test("a refresh retires the preview even if the same recipes still round to two sticks", async () => {
  let surplus = "½ stick";
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items: [butter] }),
    [preview]: () =>
      json({
        items: [{ id: "b", totals: ["1 stick"], used: ["1 stick"], surplus: [surplus], unquantified: [] }],
      }),
  });
  await user.click(await check());
  fireEvent.change(amount("butter"), { target: { value: "1 {stick}" } });
  await user.click(submit());
  await screen.findByText("Extra from purchase — ½ stick");

  await user.type(screen.getByLabelText("Add an item"), "apples");
  expect(screen.getByText("Extra from purchase — ½ stick")).toBeDefined();
  surplus = "¼ stick";
  fireEvent(window, new Event("focus"));
  await waitFor(() => {
    expect(screen.queryByRole("region", { name: "Shopping preview" })).toBeNull();
  });
  expect(amount("butter").value).toBe("1 {stick}");
  await user.click(submit());
  await screen.findByText("Extra from purchase — ¼ stick");
});

const startShopping = () => screen.findByRole("button", { name: "Shop with these amounts" });
const stopShopping = () => screen.getByRole("button", { name: "Show full quantities" });
const box = (name: RegExp) => screen.getByRole<HTMLInputElement>("checkbox", { name });

test("shops from the approved preview and reapplies only outstanding balances after a tick", async () => {
  const posted: unknown[] = [];
  const ticks: unknown[] = [];
  const extra = { ...product("apples"), product: null };
  let items = [butter, flour, extra, product("oil", "1 tbsp")];
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items }),
    [preview]: async (request) => {
      posted.push(await request.json());
      const fromButter = { id: "b", totals: ["1 stick"], used: ["½ stick"], surplus: ["¼ stick"], unquantified: [] };
      const fromFlour = { id: "f", totals: [], used: ["500 g"], surplus: [], unquantified: ["for dusting"] };
      return json({ items: posted.length === 1 ? [fromButter, fromFlour] : [fromFlour] });
    },
    "PATCH /api/v1/grocery/b": async (request) => {
      ticks.push(await request.json());
      // Somebody adds another recipe after this butter is checked off.
      items = [{ ...butter, checked: true }, { ...butter, id: "next" }, flour, extra];
      return new Response(null, { status: 204 });
    },
  });
  await user.click(await check());
  fireEvent.change(amount("butter"), { target: { value: "1/2 {stick}" } });
  fireEvent.change(amount("flour"), { target: { value: "250 g + 1/4 kg" } });
  await user.click(submit());
  await screen.findByText("Buy 1 stick");
  expect(box(/^butter: 2 sticks$/).checked).toBe(false);
  await user.click(await startShopping());
  expect(screen.queryByRole("region", { name: "Shopping preview" })).toBeNull();
  expect(box(/^butter.*Buy 1 stick.*From pantry — ½ stick.*Extra from purchase — ¼ stick/).checked).toBe(false);
  expect(box(/^flour.*Pantry covers the measured amount.*for dusting/).checked).toBe(false);
  expect(box(/^oil: 1 tbsp$/).checked).toBe(false);
  expect(box(/^apples$/).checked).toBe(false);
  expect(posted).toHaveLength(1);
  expect(ticks).toEqual([]);

  await user.click(box(/^butter/));
  await waitFor(() => {
    expect(
      screen.getAllByRole<HTMLInputElement>("checkbox", { name: "butter: 2 sticks" }).map((b) => b.checked),
    ).toEqual([true, false]);
    expect(box(/^flour.*Pantry covers the measured amount.*for dusting/).checked).toBe(false);
  });
  expect(ticks).toEqual([{ checked: true }]);
  expect(posted).toEqual([
    {
      stock: [
        { id: "b", qty: "1/2 {stick}" },
        { id: "f", qty: "250 g + 1/4 kg" },
      ],
    },
    { stock: [{ id: "f", qty: "250 g + 1/4 kg" }] },
  ]);
  await user.click(stopShopping());
  expect(box(/^flour: 500 g, for dusting$/).checked).toBe(false);
  expect(amount("flour").value).toBe("250 g + 1/4 kg");
});

test("rechecks a shopping run on every fresh list, even when the rounded totals match", async () => {
  const older = Promise.withResolvers<Response>();
  let pending: AbortSignal | undefined;
  let calls = 0;
  const result = (total: string) =>
    json({ items: [{ id: "b", totals: [total], used: ["1 stick"], surplus: [], unquantified: [] }] });
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items: [butter, product("oil", "1 tbsp")] }),
    [preview]: (request) => {
      if (++calls === 2) {
        pending = request.signal;
        return older.promise;
      }
      return result(calls === 1 ? "1 stick" : "1 stick (need ¾)");
    },
  });
  await user.click(await check());
  fireEvent.change(amount("butter"), { target: { value: "1 {stick}" } });
  await user.click(submit());
  await user.click(await startShopping());
  expect(box(/^butter.*Buy 1 stick/).disabled).toBe(false);
  fireEvent(window, new Event("focus"));
  await waitFor(() => {
    expect(pending?.aborted).toBe(false);
  });
  expect(box(/^butter/).disabled).toBe(true);
  expect(screen.queryByText("Buy 1 stick")).toBeNull();
  expect(box(/^oil: 1 tbsp$/).disabled).toBe(false);

  fireEvent(window, new Event("focus"));
  await screen.findByText("Buy 1 stick (need ¾)");
  expect(pending?.aborted).toBe(true);
  older.resolve(result("2 sticks"));
  await user.type(screen.getByLabelText("Add an item"), "apples");
  expect(box(/^butter.*Buy 1 stick \(need ¾\)/).disabled).toBe(false);
  expect(calls).toBe(3);
});

test("a failed pantry refresh hides the purchase until a fresh check or a return to full quantities", async () => {
  const later = Promise.withResolvers<Response>();
  let pending: AbortSignal | undefined;
  let calls = 0;
  const { user } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items: [butter] }),
    [preview]: (request) => {
      if (++calls === 1)
        return json({ items: [{ id: "b", totals: ["1 stick"], used: ["1 stick"], surplus: [], unquantified: [] }] });
      if (calls === 2) return json({ status: 500 }, 500);
      pending = request.signal;
      return later.promise;
    },
  });
  await user.click(await check());
  fireEvent.change(amount("butter"), { target: { value: "1 {stick}" } });
  await user.click(submit());
  await user.click(await startShopping());
  fireEvent(window, new Event("focus"));
  await screen.findByRole("alert");
  expect(box(/^butter.*unavailable/).disabled).toBe(true);
  expect(screen.queryByText("Buy 1 stick")).toBeNull();
  fireEvent(window, new Event("focus"));
  await waitFor(() => {
    expect(pending?.aborted).toBe(false);
  });
  await user.click(stopShopping());
  expect(pending?.aborted).toBe(true);
  later.resolve(json({ status: 500 }, 500));
  expect(box(/^butter: 2 sticks$/).disabled).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the last checked balance ends the run, even with new purchases of the same Product", async () => {
  let items = [butter];
  const { user, requests } = renderAt("/grocery", {
    "GET /api/v1/grocery": () => json({ items }),
    [preview]: () => json({ items: [{ id: "b", totals: [], used: ["2 sticks"], surplus: [], unquantified: [] }] }),
  });
  await user.click(await check());
  fireEvent.change(amount("butter"), { target: { value: "2 {stick}" } });
  await user.click(submit());
  await user.click(await startShopping());
  expect(box(/^butter.*Pantry covers/).checked).toBe(false);

  items = [
    { ...butter, checked: true },
    { ...butter, id: "next" },
  ];
  fireEvent(window, new Event("focus"));
  await check();
  expect(screen.queryByRole("button", { name: "Show full quantities" })).toBeNull();
  expect(screen.getAllByRole("checkbox", { name: "butter: 2 sticks" })).toHaveLength(2);
  await user.click(await check());
  expect(amount("butter").value).toBe("");
  expect(requests.filter((request) => request === preview)).toHaveLength(1);
});
