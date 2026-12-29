// @vitest-environment jsdom
import { localReferenceId, Version } from "@honestonions/recipe-schema";
import { screen } from "@testing-library/react";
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

function open(head = version) {
  const target = `sha-256:${"a".repeat(64)}`;
  return renderAt("/recipes/soup/edit", {
    "GET /api/v1/recipes/soup": () =>
      json({ ref: "soup", target, seq: 1, updatedAt: "2026-12-20T00:00:00.000Z", version: head }),
    "POST /api/v1/recipes/soup/check": () => json({ issues: [], findings: [] }),
  });
}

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
