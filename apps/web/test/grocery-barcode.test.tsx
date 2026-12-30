// @vitest-environment jsdom
import { localReferenceId } from "@honestonions/recipe-schema";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, test } from "vitest";
import type { Schemas } from "../src/api/client.ts";
import { json, renderAt, type FakeApi } from "./render.tsx";

const me = "GET /api/v1/me";
const grocery = "GET /api/v1/grocery";
const packages = "GET /api/v1/household/skus";
const save = "PUT /api/v1/household/skus";
const lookup = "POST /api/v1/household/skus/lookup";
const confirm = "POST /api/v1/household/skus/confirm";
const loadStock = "GET /api/v1/household/pantry";
const saveStock = "PATCH /api/v1/household/pantry";
const preview = "POST /api/v1/grocery/preview";
const householdId = "home";
const item = (text: string) => ({
  id: text,
  text,
  product: localReferenceId("p", text),
  totals: ["1 kg"],
  checked: false,
  recipes: ["pie"],
  unquantified: [],
});
const butter = item("butter");
const salted = item("salted butter");
const defaultItems = [butter, salted];
const binding = "b".repeat(64);
const scanBinding = "c".repeat(64);
const barcode = "001xY";
const scan = { barcode, requestedProduct: butter.product, scanId: "scan-1" };
const pack = {
  sku: "box",
  scope: "shared",
  sharedProduct: localReferenceId("p", "shared"),
  product: butter.product,
  quantity: "1/2 kg",
};
const second = {
  ...pack,
  sku: "block",
  sharedProduct: localReferenceId("p", "shared-salted"),
  product: salted.product,
  quantity: "250 g",
};
const links = [pack, second].map(({ sharedProduct, product }) => ({ householdId, sharedProduct, product }));
const initial = { accountId: "member", householdId, binding, revision: "saved", snapshot: { links, overrides: [] } };
const session = { accountId: initial.accountId, householdId, binding };
const attribution = { source: "Test catalog", link: "https://example.test/credit" };
const review = { status: "review", scan, scanBinding, revision: "review-1", candidates: [pack], attribution };
const confirmed = { status: "confirmed", householdId, scan, pack, attribution };
const found = (result: unknown = review) => json({ revision: initial.revision, result });
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
const change = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

function setup(extra: FakeApi = {}) {
  const view = renderAt("/grocery", {
    [me]: () => json({ id: initial.accountId }),
    [grocery]: () => json({ household: householdId, items: defaultItems }),
    [packages]: () => json(initial),
    [lookup]: () => found(),
    [confirm]: () => json(confirmed),
    ...extra,
  });
  const click = async (name: string | RegExp) => view.user.click(await screen.findByRole("button", { name }));
  async function open() {
    await click("Check pantry");
    await click("Check a barcode");
    await screen.findByLabelText("Barcode");
  }
  async function search() {
    change("Requested Product", butter.product);
    change("Barcode", barcode);
    await click("Look up barcode");
  }
  return { ...view, click, open, search };
}

test("each lookup needs a fresh confirmation, then an explicit usable total, preview and save", async () => {
  const sent: unknown[] = [];
  const stock = defaultItems.map(({ id, product }) => ({ id, product, revision: 7, qty: "20 g" }));
  const record = async (request: Request) => {
    sent.push([new URL(request.url).search, request.cache, request.mode, request.redirect, await request.json()]);
  };
  let attempts = 0;
  const { requests, user, click } = setup({
    [loadStock]: () => json({ stock, session }),
    [lookup]: async (request) => {
      await record(request);
      attempts++;
      return found({ ...review, scan: { ...scan, scanId: `scan-${attempts}` } });
    },
    [confirm]: async (request) => {
      await record(request);
      return json(confirmed);
    },
    [preview]: async (request) => {
      sent.push(await request.json());
      return json({ items: [{ id: butter.id, totals: ["1/2 kg"], used: ["1/2 kg"], surplus: [], unquantified: [] }] });
    },
    [saveStock]: async (request) => {
      sent.push(await request.json());
      return json({ stock });
    },
  });
  await click("Check pantry");
  await click("Load household pantry");
  await screen.findByText("Household pantry loaded.");
  change("salted butter on hand", "2 g");
  expect(requests).toEqual([me, grocery, loadStock]);
  await click("Check a barcode");
  await user.selectOptions(await screen.findByLabelText("Requested Product"), butter.product);
  const input = field("Barcode");
  await user.click(input);
  await user.paste("001\nxY");
  expect(button("Look up barcode").disabled).toBe(true);
  expect(input.value).toBe("");
  await user.paste(barcode);
  await user.keyboard("{Enter}");
  const region = within(await screen.findByRole("region", { name: "Package review" }));
  expect(region.getByText(barcode)).toBeDefined();
  expect(region.getByText(/Test catalog.*example.test/)).toBeDefined();
  expect(region.getByRole("button", { name: /Confirm 001xY .*1\/2 kg of butter .*Shared.*box/ })).toBeDefined();
  expect(sent).toEqual([
    ["", "no-store", "same-origin", "error", { binding, barcode, requestedProduct: butter.product }],
  ]);
  await click(/^Confirm /);
  expect(sent[1]).toEqual([
    "",
    "no-store",
    "same-origin",
    "error",
    {
      scan,
      scanBinding,
      expected: initial.revision,
      choice: { confirmed: true, revision: review.revision, scope: "shared", sku: "box" },
    },
  ]);
  expect(field("butter on hand").value).toBe("20 g");
  expect(requests).toEqual([me, grocery, loadStock, packages, lookup, confirm]);
  await click("Replace 20 g with 1/2 kg as the total for butter");
  expect(field("butter on hand").value).toBe("1/2 kg");
  expect(field("salted butter on hand").value).toBe("2 g");
  expect(screen.queryByRole("region", { name: "Package review" })).toBeNull();
  await click("Look up barcode");
  expect(button(/^Confirm 001xY/)).toBeDefined();
  expect(requests.filter((key) => key === confirm)).toHaveLength(1);
  change("butter on hand", "400 g");
  await click("Preview purchases");
  expect(sent[3]).toEqual({
    household: householdId,
    stock: [
      { id: butter.id, qty: "400 g" },
      { id: salted.id, qty: "2 g" },
    ],
  });
  await click("Shop with these amounts");
  expect(requests).not.toContain(saveStock);
  await click("Show full quantities");
  await click("Save household pantry");
  expect(sent[4]).toEqual({
    binding,
    stock: [
      { ...stock[0], qty: "400 g" },
      { ...stock[1], qty: "2 g" },
    ],
  });
  expect(requests).not.toContain(save);
});

test("an ambiguous match offers every package and applies only the chosen Product, never its ancestor", async () => {
  const bodies: unknown[] = [];
  const { open, search, click } = setup({
    [lookup]: () => found({ ...review, status: "ambiguous", candidates: [pack, second] }),
    [confirm]: async (request) => {
      bodies.push(await request.json());
      return json({ ...confirmed, pack: second });
    },
  });
  await open();
  await search();
  expect(screen.getAllByRole("button", { name: /^Confirm / })).toHaveLength(2);
  expect(bodies).toEqual([]);
  await click(/^Confirm .*250 g of salted butter/);
  change("butter on hand", "100 g");
  await click("Use 250 g as the total for salted butter");
  expect(bodies).toMatchObject([{ choice: { sku: "block" } }]);
  expect(field("butter on hand").value).toBe("100 g");
  expect(field("salted butter on hand").value).toBe("250 g");
});

test("a subtype without its own eligible item never fills the requested Product", async () => {
  const { open, search, click } = setup({
    [grocery]: () => json({ household: householdId, items: [butter, { ...salted, checked: true }] }),
    [lookup]: () => found({ ...review, candidates: [second] }),
    [confirm]: () => json({ ...confirmed, pack: second }),
  });
  await open();
  await search();
  await click(/^Confirm /);
  await screen.findByText(/no eligible item/);
  expect(screen.queryByRole("button", { name: /as the total/ })).toBeNull();
  expect(field("butter on hand").value).toBe("");
});

test("unknown, incompatible, unlinked and stale codes retain attribution and offer manual entry", async () => {
  const reasons = [
    ["unknown", /No package matches/],
    ["wrong-product", /different Product/],
    ["needs-mapping", /reviewed link/],
    ["stale", /out of date/],
  ] as const;
  let status: string = "";
  const { open, search, requests } = setup({ [lookup]: () => found({ status, attribution }) });
  await open();
  change("butter on hand", "12 g");
  change("Requested Product", butter.product);
  for (const code of [" 001", "001 ", "0".repeat(257)]) {
    change("Barcode", code);
    expect(button("Look up barcode").disabled).toBe(true);
  }
  for (const [next, message] of reasons) {
    status = next;
    await search();
    await screen.findByText(message);
    expect(screen.getByText(/Test catalog.*example.test/)).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Confirm / })).toBeNull();
  }
  expect(requests.filter((key) => key === lookup)).toHaveLength(reasons.length);
  expect(requests).not.toContain(confirm);
  expect(field("butter on hand").value).toBe("12 g");
});

test("editing the code retires a late lookup and switching Products retires a pending confirmation", async () => {
  const waiting = Promise.withResolvers<Response>();
  const checking = Promise.withResolvers<Response>();
  let first: AbortSignal | undefined;
  let last: AbortSignal | undefined;
  const { open, search, click } = setup({
    [lookup]: (request) => {
      if (first) return found();
      first = request.signal;
      return waiting.promise;
    },
    [confirm]: (request) => {
      last = request.signal;
      return checking.promise;
    },
  });
  await open();
  await search();
  await waitFor(() => {
    expect(first?.aborted).toBe(false);
  });
  change("Barcode", "1");
  expect(first?.aborted).toBe(true);
  await search();
  await click(/^Confirm /);
  await waitFor(() => {
    expect(last?.aborted).toBe(false);
  });
  change("Requested Product", salted.product);
  expect(last?.aborted).toBe(true);
  await act(async () => {
    waiting.resolve(found());
    checking.resolve(json(confirmed));
    await Promise.all([waiting.promise, checking.promise]);
  });
  expect(screen.queryByRole("region", { name: "Package review" })).toBeNull();
  expect(field("butter on hand").value).toBe("");
});

test.each([
  ["a stale scan", () => json({}, 409)],
  ["a different scan", () => json({ ...confirmed, scan: { ...scan, scanId: "other" } })],
  ["a changed size", () => json({ ...confirmed, pack: { ...pack, quantity: "3 kg" } })],
  ["a different SKU", () => json({ ...confirmed, pack: second })],
  ["changed attribution", () => json({ ...confirmed, attribution: { ...attribution, source: "elsewhere" } })],
] as const)("confirmation for %s requires a fresh review and preserves manual amounts", async (_, result) => {
  const { open, search, click } = setup({ [confirm]: result });
  await open();
  change("butter on hand", "3 g");
  await search();
  await click(/^Confirm /);
  expect((await screen.findByRole("alert")).textContent).toContain("review changed");
  expect(screen.queryByRole("region", { name: "Package review" })).toBeNull();
  expect(field("butter on hand").value).toBe("3 g");
});

const empty = { ...initial, revision: null, snapshot: { links: [], overrides: [] } };
const privateRow = { householdId, product: butter.product, quantity: "1/2 kg", barcodes: [barcode, "01"] };
const existing = { ...privateRow, sku: "saved-package" };
const saved = { ...initial, snapshot: { links, overrides: [existing] } };
const edit = "Edit household packages";
const inspect = "Review household packages";
const submit = "Save household packages";

test("a new private correction needs a reviewed snapshot, then another lookup and confirmation", async () => {
  let changes: Schemas["ChangeHouseholdSkus"] | undefined;
  const choice = { scope: "household", sku: existing.sku, product: existing.product, quantity: existing.quantity };
  const { open, click, search, requests } = setup({
    [packages]: () => json(empty),
    [lookup]: () =>
      changes ? found({ ...review, candidates: [choice] }) : json({ revision: null, result: { status: "unknown" } }),
    [save]: async (request) => {
      changes = (await request.json()) as Schemas["ChangeHouseholdSkus"];
      return json({ revision: initial.revision, snapshot: { links: [], overrides: [existing] } });
    },
    [confirm]: () => json({ ...confirmed, pack: choice }),
  });
  await open();
  await search();
  await screen.findByText(/No package matches/);
  await click(edit);
  await click("Add household package");
  expect(field("Barcode 1").value).toBe(barcode);
  expect(field("Household Product").value).toBe(butter.product);
  for (const qty of ["0 g", "~250 g", "12-14 g", "1/2 kg + 25 g", "1 h", "0.5 kg"]) {
    change("Package quantity", qty);
    await click(inspect);
    expect(screen.getByRole("alert").textContent).toContain("positive exact quantity");
  }
  change("Package quantity", privateRow.quantity);
  await click("Add barcode");
  change("Barcode 2", barcode);
  await click(inspect);
  expect(screen.getByRole("alert").textContent).toContain("more than once");
  change("Barcode 2", "01");
  await click(inspect);
  const summary = screen.getByRole("region", { name: inspect });
  expect(summary.textContent).toContain("1/2 kg");
  expect(summary.textContent).toContain('"001xY" "01"');
  expect(requests).not.toContain(save);
  await click(submit);
  await screen.findByText(/Household packages saved/);
  expect(changes).toEqual({
    binding,
    expected: null,
    reviewed: true,
    snapshot: { links: [], overrides: [privateRow] },
  });
  expect(requests).toEqual([me, grocery, packages, lookup, save]);
  expect(field("butter on hand").value).toBe("");
  await click("Look up barcode");
  await click(/Confirm 001xY .*Household SKU saved-package/);
  await click("Use 1/2 kg as the total for butter");
  expect(field("butter on hand").value).toBe("1/2 kg");
  expect(requests).toEqual([me, grocery, packages, lookup, save, lookup, confirm]);
});

test("changing aliases retains identity, replacing size assigns a new SKU and removing restores ordinary lookup", async () => {
  const edits: unknown[] = [];
  const renamed = { ...existing, barcodes: ["0002"] };
  const replacement = { ...renamed, sku: "larger", quantity: "750 g" };
  const replies = [[renamed], [replacement], []];
  const { open, click } = setup({
    [packages]: () => json(saved),
    [save]: async (request) => {
      edits.push(await request.json());
      return json({ revision: String(edits.length), snapshot: { links, overrides: replies[edits.length - 1] } });
    },
  });
  await open();
  await click(edit);
  await click("Remove barcode 2");
  change("Barcode 1", "0002");
  await click(inspect);
  expect(screen.getByText("Removing or replacing")).toBeDefined();
  expect(screen.getByText('"001xY"')).toBeDefined();
  expect(screen.getByText('"0002"')).toBeDefined();
  await click(submit);
  expect(edits[0]).toEqual({
    binding,
    expected: initial.revision,
    reviewed: true,
    snapshot: { links, overrides: [renamed] },
  });
  await click(edit);
  change("Package quantity", "750 g");
  await click(inspect);
  await click(submit);
  expect(edits[1]).toEqual({
    binding,
    expected: "1",
    reviewed: true,
    snapshot: { links, overrides: [{ ...privateRow, barcodes: ["0002"], quantity: "750 g" }] },
  });
  await click(edit);
  await click("Remove package 1");
  await click(inspect);
  expect(screen.getByText(/SKU larger/)).toBeDefined();
  await click(submit);
  expect(edits[2]).toEqual({ binding, expected: "2", reviewed: true, snapshot: { links, overrides: [] } });
});

test("a failed edit keeps the review, while a conflict retires it until the next read", async () => {
  let count = 0;
  const { open, click, requests } = setup({
    [packages]: () => json(saved),
    [save]: () => json({}, ++count === 1 ? 422 : 409),
  });
  await open();
  change("butter on hand", "2 g");
  await click(edit);
  await click(`Remove link for ${pack.sharedProduct}`);
  await click(inspect);
  await click(submit);
  expect((await screen.findByRole("alert")).textContent).toContain("Check the barcodes");
  await click("Back to editing");
  expect(screen.queryByRole("button", { name: `Remove link for ${pack.sharedProduct}` })).toBeNull();
  await click(inspect);
  await click(submit);
  expect((await screen.findByRole("alert")).textContent).toContain("review changed");
  expect(screen.queryByRole("button", { name: submit })).toBeNull();
  expect(field("butter on hand").value).toBe("2 g");
  await click("Close barcode check");
  await click("Check a barcode");
  await click(edit);
  expect(button(`Remove link for ${pack.sharedProduct}`)).toBeDefined();
  expect(requests.filter((key) => key === packages)).toHaveLength(2);
});

test("no identity means no package request even when the grocery list is available", async () => {
  const { click, requests } = setup({ [me]: () => json({}, 500) });
  await click("Check pantry");
  expect(screen.queryByRole("button", { name: "Check a barcode" })).toBeNull();
  change("butter on hand", "15 g");
  expect(requests).toEqual([me, grocery]);
});

test.each([
  ["another account", { ...saved, accountId: "other" }],
  ["another household", { ...saved, householdId: "other" }],
  ["an unbound login", { ...saved, binding: "" }],
  ["a foreign package", { ...saved, snapshot: { links, overrides: [{ ...existing, householdId: "other" }] } }],
] as const)("a snapshot from %s never exposes its contents", async (_, data) => {
  const { click, requests } = setup({ [packages]: () => json(data) });
  await click("Check pantry");
  await click("Check a barcode");
  expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
  expect(screen.queryByRole("button", { name: edit })).toBeNull();
  expect(screen.queryByLabelText("Barcode")).toBeNull();
  expect(requests).toEqual([me, grocery, packages]);
});

test.each([401, 403, 404, 409])(
  "losing package access (%i) removes the list and pending private forms",
  async (status) => {
    const { open, search } = setup({ [lookup]: () => json({}, status) });
    await open();
    await search();
    expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
    expect(screen.queryByLabelText("Barcode")).toBeNull();
    expect(screen.queryByLabelText("butter on hand")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  },
);

test("a background loss of membership stops even a delayed private save", async () => {
  const reply = Promise.withResolvers<Response>();
  let lost = false;
  let signal: AbortSignal | undefined;
  const { open, click } = setup({
    [grocery]: () => (lost ? json({}, 404) : json({ household: householdId, items: defaultItems })),
    [packages]: () => json(saved),
    [save]: (request) => {
      signal = request.signal;
      return reply.promise;
    },
  });
  await open();
  await click(edit);
  await click("Remove package 1");
  await click(inspect);
  await click(submit);
  await waitFor(() => {
    expect(signal?.aborted).toBe(false);
  });
  lost = true;
  fireEvent(window, new Event("focus"));
  await screen.findByRole("alert");
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    reply.resolve(json({ revision: "late", snapshot: initial.snapshot }));
    await reply.promise;
  });
  expect(screen.queryByText(/Household packages saved/)).toBeNull();
  expect(screen.queryByRole("region", { name: inspect })).toBeNull();
});

test("replacing a grocery row retires its scan, and browser restoration drops the previous form", async () => {
  let current = butter;
  const { open, search, click } = setup({
    [grocery]: () => json({ household: householdId, items: [current, salted] }),
  });
  await open();
  change("salted butter on hand", "5 g");
  await search();
  await click(/^Confirm /);
  await screen.findByRole("button", { name: /as the total/ });
  current = { ...butter, id: "next" };
  fireEvent(window, new Event("focus"));
  await screen.findByRole("button", { name: "Check a barcode" });
  expect(screen.queryByRole("button", { name: /as the total/ })).toBeNull();
  expect(field("butter on hand").value).toBe("");
  expect(field("salted butter on hand").value).toBe("5 g");
  await click("Check a barcode");
  await click(edit);
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  expect(screen.queryByRole("form", { name: edit })).toBeNull();
  await click("Check pantry");
  expect(field("salted butter on hand").value).toBe("");
});

test("switching tabs closes a private review and a replacement login cannot reuse the pantry visit", async () => {
  let current = initial;
  const { open, search, click } = setup({ [packages]: () => json(current) });
  await open();
  await search();
  await screen.findByText(/Test catalog.*example.test/);
  change("butter on hand", "1 g");
  try {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    fireEvent(document, new Event("visibilitychange"));
    expect(screen.queryByRole("region", { name: "Package review" })).toBeNull();
  } finally {
    Reflect.deleteProperty(document, "hidden");
  }
  expect(field("butter on hand").value).toBe("1 g");
  current = { ...initial, binding: "f".repeat(64) };
  await click("Check a barcode");
  expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
  expect(screen.queryByRole("button", { name: edit })).toBeNull();
  expect(screen.queryByLabelText("butter on hand")).toBeNull();
  expect(screen.queryByRole("button", { name: "Load household pantry" })).toBeNull();
});

test("a late household read after signing out cannot repopulate the barcode panel", async () => {
  const reply = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  const { click } = setup({
    [packages]: (request) => {
      signal = request.signal;
      return reply.promise;
    },
    "POST /api/auth/sign-out": () => json({}, 409),
  });
  await click("Check pantry");
  await click("Check a barcode");
  await waitFor(() => {
    expect(signal?.aborted).toBe(false);
  });
  await click("Sign out");
  await waitFor(() => {
    expect(signal?.aborted).toBe(true);
  });
  await act(async () => {
    reply.resolve(json(saved));
    await reply.promise;
  });
  expect(screen.queryByRole("button", { name: edit })).toBeNull();
  expect(screen.queryByLabelText("Barcode")).toBeNull();
  expect(screen.queryByLabelText("butter on hand")).toBeNull();
});

test.each([
  ["different code", () => found({ ...review, scan: { ...scan, barcode: "001xy" } })],
  ["different Product", () => found({ ...review, scan: { ...scan, requestedProduct: salted.product } })],
  ["different revision", () => json({ revision: "new", result: review })],
  ["invalid size", () => found({ ...review, candidates: [{ ...pack, quantity: "0 g" }] })],
] as const)("a lookup with a %s never offers a confirmation", async (_, result) => {
  const { open, search, requests } = setup({ [lookup]: result });
  await open();
  await search();
  expect((await screen.findByRole("alert")).textContent).toContain("review changed");
  expect(screen.queryByRole("region", { name: "Package review" })).toBeNull();
  expect(requests).not.toContain(confirm);
});

const balances = defaultItems.map(({ id, product }) => ({ id, product, revision: 2, qty: "5 g" }));

test("a changed account clears a confirmed balance and cannot send the former account’s draft", async () => {
  let accountId = initial.accountId;
  const { click, search, requests } = setup({
    [loadStock]: () => json({ stock: balances, session }),
    [saveStock]: () => json({ stock: balances }),
    [packages]: () => json({ ...initial, accountId }),
  });
  await click("Check pantry");
  await click("Load household pantry");
  await click("Check a barcode");
  await screen.findByLabelText("Barcode");
  change("salted butter on hand", "85 g");
  await search();
  await click(/^Confirm /);
  await click(/^Replace 5 g with 1\/2 kg/);
  const formerSave = button("Save household pantry");
  await click("Close barcode check");
  accountId = "another member";
  await click("Check a barcode");
  expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
  expect(screen.queryByRole("button", { name: "Save household pantry" })).toBeNull();
  expect(screen.queryByLabelText("butter on hand")).toBeNull();
  expect(screen.queryByLabelText("salted butter on hand")).toBeNull();
  fireEvent.click(formerSave);
  expect(requests).not.toContain(saveStock);
});

test("a pantry reload cannot reset the grocery visit’s original session binding", async () => {
  let current = binding;
  const { click, open, requests } = setup({
    [loadStock]: () => json({ stock: balances, session }),
    [packages]: () => json({ ...initial, binding: current }),
  });
  await open();
  await click("Close barcode check");
  await click("Load household pantry");
  await screen.findByText("Household pantry loaded.");
  current = "e".repeat(64);
  await click("Check a barcode");
  expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
  expect(screen.queryByLabelText("Barcode")).toBeNull();
  expect(screen.queryByLabelText("butter on hand")).toBeNull();
  expect(screen.queryByRole("button", { name: "Load household pantry" })).toBeNull();
  expect(requests.filter((key) => key === packages)).toHaveLength(2);
});

test("a confirmation for another household closes the entire visit", async () => {
  const { open, search, click } = setup({ [confirm]: () => json({ ...confirmed, householdId: "other" }) });
  await open();
  change("butter on hand", "3 g");
  await search();
  await click(/^Confirm /);
  expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
  expect(screen.queryByRole("region", { name: "Package review" })).toBeNull();
  expect(screen.queryByLabelText("butter on hand")).toBeNull();
});

test("a cancelled lookup’s late 404 leaves a newer confirmation and unrelated manual entry intact", async () => {
  const delayed = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  const { open, search, click } = setup({
    [lookup]: (request) => {
      if (signal) return found();
      signal = request.signal;
      return delayed.promise;
    },
  });
  await open();
  change("salted butter on hand", "333 g");
  await search();
  await waitFor(() => {
    expect(signal?.aborted).toBe(false);
  });
  change("Barcode", "other");
  expect(signal?.aborted).toBe(true);
  await search();
  await click(/^Confirm /);
  await screen.findByRole("button", { name: /as the total/ });
  await act(async () => {
    delayed.resolve(json({}, 404));
    await delayed.promise;
  });
  expect(field("salted butter on hand").value).toBe("333 g");
  expect(button(/as the total/)).toBeDefined();
});

test.each([
  ["POST /api/v1/grocery", "Add"],
  ["POST /api/v1/grocery/clear-checked", "Clear checked"],
])("a membership 404 on %s closes the private editor", async (route, action) => {
  const { open, click } = setup({
    [grocery]: () => json({ household: householdId, items: [butter, { ...salted, checked: true }] }),
    [route]: () => json({}, 404),
  });
  await open();
  await click(edit);
  await click("Add household package");
  change("Package quantity", "300 g");
  change("Add an item", "flour");
  await click(action);
  expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
  expect(screen.queryByRole("form", { name: edit })).toBeNull();
  expect(screen.queryByLabelText("Add an item")).toBeNull();
});

test("adding unrelated groceries preserves a household correction through editing, review and save", async () => {
  const delayed = Promise.withResolvers<Response>();
  const row = { householdId, product: butter.product, quantity: "300 g", barcodes: [barcode] };
  let items = [butter];
  const { open, click, requests } = setup({
    [grocery]: () => json({ household: householdId, items }),
    [save]: () => delayed.promise,
  });
  await open();
  change("Requested Product", butter.product);
  change("Barcode", barcode);
  await click(edit);
  await click("Add household package");
  change("Package quantity", row.quantity);
  items = [...items, salted];
  fireEvent(window, new Event("focus"));
  await screen.findByLabelText("salted butter on hand");
  expect(field("Package quantity").value).toBe(row.quantity);
  expect(field("Barcode 1").value).toBe(barcode);
  await click(inspect);
  await click(submit);
  await waitFor(() => {
    expect(requests).toContain(save);
  });
  items = [...items, item("flour")];
  fireEvent(window, new Event("focus"));
  await screen.findByLabelText("flour on hand");
  expect(button(submit).disabled).toBe(true);
  delayed.resolve(json({ revision: "next", snapshot: { links, overrides: [{ ...row, sku: "new" }] } }));
  await screen.findByText(/Household packages saved/);
  expect(field("Barcode").value).toBe(barcode);
});

test("stored line breaks display distinctly, round trip unchanged and require deliberate replacement", async () => {
  const barcodes = ["12\n3", "123", "12\r\n3"];
  const row = { ...existing, barcodes };
  const changes: unknown[] = [];
  const { open, click } = setup({
    [packages]: () => json({ ...saved, snapshot: { links, overrides: [row] } }),
    [save]: async (request) => {
      changes.push(await request.json());
      return json({
        revision: "next",
        snapshot: { links, overrides: [{ ...row, barcodes: [barcodes[0], "124", barcodes[2]] }] },
      });
    },
  });
  await open();
  await click(edit);
  expect(field("Barcode 1").readOnly).toBe(true);
  expect(field("Barcode 1").value).toBe('"12\\n3"');
  expect(field("Barcode 2").value).toBe("123");
  expect(field("Barcode 3").value).toBe('"12\\r\\n3"');
  change("Barcode 2", "124");
  await click(inspect);
  await click(submit);
  expect(changes).toEqual([
    {
      binding,
      expected: initial.revision,
      reviewed: true,
      snapshot: { links, overrides: [{ ...existing, barcodes: ["12\n3", "124", "12\r\n3"] }] },
    },
  ]);
  await click(edit);
  await click("Replace Barcode 1");
  expect(field("Barcode 1").readOnly).toBe(false);
  expect(field("Barcode 1").value).toBe("");
  change("Barcode 1", "00123");
  await click(inspect);
  expect(screen.getByText('"00123"')).toBeDefined();
  expect(changes).toHaveLength(1);
});

test.each(["tab switch", "second confirmation conflict"])(
  "the original shopper's confirmed amount cannot be saved by another household member after a %s",
  async (scenario) => {
    let switched = false;
    const { click, search, requests } = setup({
      [me]: () => json({ id: switched ? "other" : initial.accountId }),
      [loadStock]: () => json({ stock: balances, session }),
      [saveStock]: () => json({ stock: balances }),
      [confirm]: () => (switched ? json({}, 409) : json(confirmed)),
    });
    await click("Check pantry");
    await click("Load household pantry");
    await screen.findByText("Household pantry loaded.");
    await click("Check a barcode");
    await screen.findByLabelText("Barcode");
    await search();
    await click(/^Confirm /);
    await click(/^Replace 5 g with 1\/2 kg/);
    expect(field("butter on hand").value).toBe("1/2 kg");
    if (scenario === "tab switch") {
      try {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        fireEvent(document, new Event("visibilitychange"));
        switched = true;
      } finally {
        Reflect.deleteProperty(document, "hidden");
      }
      fireEvent(document, new Event("visibilitychange"));
      fireEvent(window, new Event("focus"));
    } else {
      await click("Look up barcode");
      await screen.findByRole("button", { name: /^Confirm / });
      switched = true;
      await click(/^Confirm /);
      expect((await screen.findByRole("alert")).textContent).toContain("review changed");
    }
    await click("Save household pantry");
    expect(requests).not.toContain(saveStock);
    expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
    expect(screen.queryByLabelText("butter on hand")).toBeNull();
  },
);

test("a manual pantry edit sends the original binding even when the account changes after the last check", async () => {
  const writes: unknown[] = [];
  const { click, requests } = setup({
    [loadStock]: (request) => {
      expect(new URL(request.url).searchParams.get("session")).toBe("true");
      return json({ stock: balances, session });
    },
    [saveStock]: async (request) => {
      writes.push(await request.json());
      return json({}, 403);
    },
  });
  await click("Check pantry");
  await click("Load household pantry");
  await screen.findByText("Household pantry loaded.");
  change("butter on hand", "81 g");
  await click("Save household pantry");
  expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
  expect(writes).toEqual([{ binding, stock: [{ ...balances[0], qty: "81 g" }] }]);
  expect(requests).toEqual([me, grocery, loadStock, me, saveStock]);
  expect(screen.queryByLabelText("butter on hand")).toBeNull();
});

test.each([undefined, { ...session, accountId: "other" }, { ...session, binding: "f".repeat(64) }])(
  "a pantry read cannot replace a package session with %j",
  async (next) => {
    const { click, open, requests } = setup({ [loadStock]: () => json({ stock: balances, session: next }) });
    await open();
    await click("Load household pantry");
    expect((await screen.findByRole("alert")).textContent).toContain("sign-in");
    expect(screen.queryByLabelText("butter on hand")).toBeNull();
    expect(requests).not.toContain(saveStock);
  },
);

test("a delayed account check cannot submit a draft after the shopper closes the pantry", async () => {
  const delayed = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  let count = 0;
  const { click, requests } = setup({
    [me]: (request) => {
      if (++count === 1) return json({ id: initial.accountId });
      signal = request.signal;
      return delayed.promise;
    },
    [loadStock]: () => json({ stock: balances, session }),
  });
  await click("Check pantry");
  await click("Load household pantry");
  await screen.findByText("Household pantry loaded.");
  change("butter on hand", "19 g");
  await click("Save household pantry");
  await waitFor(() => {
    expect(signal?.aborted).toBe(false);
  });
  await click("Check pantry");
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    delayed.resolve(json({ id: initial.accountId }));
    await delayed.promise;
  });
  expect(requests).not.toContain(saveStock);
});

test("a failed account check and an ordinary balance conflict preserve manual amounts", async () => {
  let offline = false;
  const { click, requests } = setup({
    [me]: () => (offline ? json({}, 500) : json({ id: initial.accountId })),
    [loadStock]: () => json({ stock: balances, session }),
    [saveStock]: () => json({}, 409),
  });
  await click("Check pantry");
  await click("Load household pantry");
  await screen.findByText("Household pantry loaded.");
  change("butter on hand", "19 g");
  offline = true;
  await click("Save household pantry");
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn't check your sign-in");
  expect(field("butter on hand").value).toBe("19 g");
  expect(requests).not.toContain(saveStock);
  offline = false;
  await click("Save household pantry");
  expect((await screen.findByRole("alert")).textContent).toContain("Load again");
  expect(field("butter on hand").value).toBe("19 g");
  expect(screen.queryByRole("button", { name: "Save household pantry" })).toBeNull();
  expect(requests.filter((key) => key === saveStock)).toHaveLength(1);
});
