// @vitest-environment jsdom
import { isDeepStrictEqual } from "node:util";
import { localReferenceId, FORMAT, Version } from "@honestonions/recipe-schema";
import { configure, getConfig, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { json, renderAt } from "./render.tsx";

const version = Version.parse({
  format: FORMAT,
  implementation: {
    id: "toast-l0",
    name: "Toast",
    maturity: "L0",
    raw_ingredients: ["2 slices bread", "Butter to taste"],
    produces: [{ port: "out", product: localReferenceId("p", "toast") }],
    params: {},
    nodes: [
      { id: "step-1", kind: "op", technique: localReferenceId("t", "step"), text: "Toast the bread." },
      { id: "step-2", kind: "op", technique: localReferenceId("t", "step"), text: "Butter it.", after: ["step-1"] },
    ],
    outputs: { out: { from: "step-2" } },
  },
  parents: [],
  lock: {},
});

const originalStrictMode = getConfig().reactStrictMode;
afterEach(() => {
  configure({ reactStrictMode: originalStrictMode });
});

function open() {
  const target = `sha-256:${"a".repeat(64)}`;
  const checked: Promise<unknown>[] = [];
  const saved: Promise<unknown>[] = [];
  const { user } = renderAt("/recipes/toast/edit", {
    "GET /api/v1/recipes/toast": () =>
      json({ ref: "toast", target, seq: 1, updatedAt: "2026-12-20T00:00:00.000Z", version }),
    "POST /api/v1/recipes/toast/check": (request) => {
      checked.push(request.json());
      return json({ issues: [], findings: [] });
    },
    "POST /api/v1/recipes/toast/versions": (request) => {
      saved.push(request.json());
      return json({ id: `sha-256:${"b".repeat(64)}`, seq: 2 }, 201);
    },
  });

  return { user, checked, saved };
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

test("L0 offers ordered steps without structured ingredients, edge edits or extraction", async () => {
  const { user } = open();
  const add = await screen.findByRole("button", { name: "Add a step" });
  expect(screen.getByText("2 slices bread")).toBeDefined();
  expect(screen.getByText("Butter to taste")).toBeDefined();
  expect.soft(screen.queryByRole("textbox", { name: "New ingredient" })).toBeNull();
  expect.soft(screen.queryByRole("textbox", { name: "Name of the new recipe" })).toBeNull();
  expect.soft(screen.queryByRole("button", { name: "Extract" })).toBeNull();

  await user.click(add);
  expect.soft(screen.queryAllByRole("checkbox", { name: /^Select / })).toHaveLength(0);
  expect.soft(screen.queryAllByRole("combobox", { name: /^Add an input / })).toHaveLength(0);
  expect.soft(screen.queryAllByRole("button", { name: /^Remove / })).toHaveLength(0);
});

test("L0 graph selection and dragging leave the ordered chain and undo history intact", async () => {
  const { user, checked, saved } = open();
  await user.click(await screen.findByRole("button", { name: "Add a step" }));
  const source = button("Toast the bread.");
  const target = button("New step");
  await user.click(source);
  expect(source.getAttribute("aria-pressed")).toBe("true");
  await user.pointer([{ keys: "[MouseLeft>]", target: source }, { target }, { keys: "[/MouseLeft]", target }]);
  expect(screen.getByRole("region", { name: "Recipe graph" }).querySelectorAll("path[data-from]")).toHaveLength(2);
  await user.click(button("Undo"));
  expect(button("Undo").disabled).toBe(true);
  expect(button("Save").disabled).toBe(true);

  const text = screen.getByDisplayValue("Butter it.");
  await user.clear(text);
  await user.type(text, "Spread the butter.");
  await user.tab();
  await user.click(button("Save"));
  await waitFor(() => {
    expect(saved).toHaveLength(1);
  });
  for (const draft of await Promise.all(checked)) Version.parse(draft);
  expect(Version.parse(await saved[0]).implementation).toEqual({
    ...version.implementation,
    nodes: [version.implementation.nodes[0], { ...version.implementation.nodes[1], text: "Spread the butter." }],
  });
});

test("L0 reports a deleted output, keeps at least one step and recovers on undo", async () => {
  const { user } = open();
  await user.click(await screen.findByRole("button", { name: /^Delete Step 2 / }));
  expect(screen.getByRole("region", { name: "Problems" }).textContent).toContain("output out from unknown node step-2");
  expect(button("Save").disabled).toBe(true);
  expect(button("Delete Step 1 (Toast the bread.)").disabled).toBe(true);
  await user.click(button("Undo"));
  expect(screen.queryByRole("region", { name: "Problems" })).toBeNull();
  await user.click(button("Delete Step 1 (Toast the bread.)"));
  expect(button("Delete Step 1 (Butter it.)").disabled).toBe(true);
  expect(button("Save").disabled).toBe(false);
});

test.each([false, true])(
  "appending steps to an L0 import keeps the chain and raw ingredients through undo and save (Strict Mode %s)",
  async (reactStrictMode) => {
    configure({ reactStrictMode });
    const { user, checked, saved } = open();
    const add = await screen.findByRole("button", { name: "Add a step" });
    await user.click(add);
    await user.click(add);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(saved).toHaveLength(1);
    });

    const drafts = (await Promise.all(checked)).map((body) => Version.parse(body));
    for (const { implementation } of drafts) {
      expect(implementation.maturity).toBe("L0");
      expect(implementation.raw_ingredients).toEqual(version.implementation.raw_ingredients);
    }

    // Strict Mode can repeat a check. Undo returns to an earlier draft after a different one.
    const changes = drafts.filter((draft, index) => !isDeepStrictEqual(draft, drafts[index - 1]));
    const original = version.implementation.nodes;
    const three = [...original, { id: "step", kind: "op", after: ["step-2"] }];
    const four = [...three, { id: "step-3", kind: "op", after: ["step"] }];
    expect(changes.map((draft) => draft.implementation.nodes)).toMatchObject([original, three, four, three]);
    expect(changes.at(-1)).toEqual(changes[1]);
    expect(Version.parse(await saved[0])).toEqual(changes.at(-1));
  },
);
