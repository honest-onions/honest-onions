// @vitest-environment jsdom
import { localReferenceId, Version } from "@honestonions/recipe-schema";
import { screen, waitFor } from "@testing-library/react";
import { expect, test } from "vitest";
import { withAmount } from "../src/ui/draft.ts";
import { json, renderAt } from "./render.tsx";

const version = Version.parse({
  format: "recipe-graph/1.0",
  implementation: {
    id: "soup",
    params: {
      texture: { kind: "state", default: "smooth" },
      amount: { kind: "quantity", default: "250 g" },
    },
    produces: [{ port: "out", product: localReferenceId("p", "soup") }],
    nodes: [
      { id: "peas", kind: "input", product: localReferenceId("p", "peas"), qty: "100 g" },
      {
        id: "broth",
        kind: "use",
        product: localReferenceId("p", "broth"),
        qty: "200 g",
        measured: "after",
        select: { buy: {} },
      },
      { id: "mix", kind: "op", technique: localReferenceId("t", "mix"), text: "Mix.", in: ["peas", "broth"] },
    ],
    outputs: { out: { from: "mix" } },
  },
  parents: [],
  lock: {},
});

function open(head = version, saved: Version[] = []) {
  const target = `sha-256:${"a".repeat(64)}`;
  return renderAt("/recipes/soup/edit", {
    "GET /api/v1/recipes/soup": () =>
      json({ ref: "soup", target, seq: 1, updatedAt: "2026-12-20T00:00:00.000Z", version: head }),
    "POST /api/v1/recipes/soup/check": () => json({ issues: [], findings: [] }),
    "POST /api/v1/recipes/soup/versions": async (request) => {
      saved.push(Version.parse(await request.json()));
      return json({ id: `sha-256:${"b".repeat(64)}`, seq: 2 }, 201);
    },
  });
}

function perBatchVersion() {
  const draft = structuredClone(version);
  const impl = draft.implementation;
  impl.equipment = { box: { type: localReferenceId("e", "container") } };
  impl.nodes.push({
    id: "liner",
    kind: "input",
    product: localReferenceId("p", "liner"),
    qty: "1",
    scaling: "fixed",
    per_batch: "box",
  });
  const mix = impl.nodes.find((node) => node.kind === "op")!;
  mix.in?.push("liner");
  mix.uses = ["box"];
  return draft;
}

test("shows the batch slot and preserves it when editing the amount", async () => {
  const draft = perBatchVersion();
  open(draft);
  expect(await screen.findByText("Amount per box batch")).toBeDefined();
  const edited = withAmount(draft, "liner", "2");
  expect(Version.parse(edited).implementation.nodes.at(-1)).toMatchObject({
    qty: "2",
    scaling: "fixed",
    per_batch: "box",
  });
});

test.each([
  ["Range", "~1-2"],
  ["At least", "~>=1"],
  ["At most", "~<=1"],
])("preserves the batch slot and fixed scaling after editing a %s in Simple", async (kind, qty) => {
  const saved: Version[] = [];
  const { user } = open(perBatchVersion(), saved);
  const type = await screen.findByRole("combobox", { name: "Amount type for liner" });
  await user.selectOptions(type, kind);
  if (kind === "Range") await user.keyboard("2{Tab}");
  await user.selectOptions(screen.getByRole("combobox", { name: "Precision of liner" }), "Approximate");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => {
    expect(saved).toHaveLength(1);
  });
  expect(saved[0]?.implementation.nodes.at(-1)).toMatchObject({ qty, scaling: "fixed", per_batch: "box" });
});

test("a batch rate takes one measure and an unsupported compound in Advanced can be corrected", async () => {
  const { user } = open(perBatchVersion());
  await screen.findByText("Amount per box batch");
  expect(screen.queryByRole("button", { name: "Add measure for liner" })).toBeNull();
  expect(screen.getByRole("button", { name: "Add measure for peas" })).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Advanced amount for liner" }));
  const amount = screen.getByRole("textbox", { name: "Amount of liner" });
  await user.clear(amount);
  await user.type(amount, "1 + 1/2");
  await user.tab();
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
  expect(save.disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("one measure per batch");
  await user.clear(amount);
  await user.type(amount, "3/2");
  await user.tab();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(save.disabled).toBe(false);
});

test("opening and leaving an existing quantity reference preserves the expression", async () => {
  const { user } = open(withAmount(version, "peas", "$amount"));
  const amount = await screen.findByRole<HTMLInputElement>("textbox", { name: "Amount of peas" });
  expect(amount.value).toBe("$amount");
  expect(screen.queryByRole("combobox", { name: "Unit for peas" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Simple amount for peas" }).disabled).toBe(true);
  await user.click(amount);
  await user.tab();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo" }).disabled).toBe(true);
});

test.each(["peas", "broth"])("a new state reference in the amount of %s blocks saving until corrected", async (id) => {
  const { user, requests } = open();
  await user.click(await screen.findByRole("button", { name: `Advanced amount for ${id}` }));
  const amount = await screen.findByRole("textbox", { name: `Amount of ${id}` });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
  const problem = `soup/${id}: state param $texture is not a quantity`;

  await user.clear(amount);
  await user.type(amount, "$texture");
  await user.tab();
  expect(save.disabled).toBe(true);
  expect(screen.getByText(problem)).toBeDefined();
  await user.click(save);
  expect(requests).not.toContain("POST /api/v1/recipes/soup/versions");

  await user.clear(amount);
  await user.type(amount, "$amount");
  await user.tab();
  expect(screen.queryByText(problem)).toBeNull();
  expect(save.disabled).toBe(false);
});
