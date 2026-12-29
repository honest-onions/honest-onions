// @vitest-environment jsdom
import { isDeepStrictEqual } from "node:util";
import { localReferenceId, FORMAT, Version } from "@honestonions/recipe-schema";
import { configure, getConfig, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { json, renderAt } from "./render.tsx";

const rinse = { id: "rinse", kind: "op", technique: localReferenceId("t", "step"), text: "Rinse the apple." };
const slice = {
  id: "slice",
  kind: "op",
  technique: localReferenceId("t", "step"),
  text: "Slice it.",
  after: ["rinse"],
};
const serve = { id: "serve", kind: "op", technique: localReferenceId("t", "step"), text: "Serve it." };
const apple = { id: "apple", kind: "input", product: localReferenceId("p", "apple"), qty: "1 {apple}" };
const rinseApple = { ...rinse, in: ["apple"] };

const originalStrictMode = getConfig().reactStrictMode;
afterEach(() => {
  configure({ reactStrictMode: originalStrictMode });
});

const cases = [
  {
    maturity: "L0",
    ingredients: { raw_ingredients: ["1 apple", "A pinch of salt"] },
    nodes: [rinse, slice, { ...serve, after: ["slice"] }],
    remaining: [rinse, { ...serve, after: ["rinse"] }],
  },
  {
    maturity: "L1",
    ingredients: {},
    nodes: [apple, rinseApple, slice, { ...serve, after: ["slice"] }],
    remaining: [apple, rinseApple, serve],
  },
];

test.each(cases.flatMap((item) => [false, true].map((reactStrictMode) => ({ ...item, reactStrictMode }))))(
  "deleting a middle step, undoing and saving preserves $maturity ordering rules (Strict Mode $reactStrictMode)",
  async ({ maturity, ingredients, nodes, remaining, reactStrictMode }) => {
    configure({ reactStrictMode });
    const version = Version.parse({
      format: FORMAT,
      implementation: {
        id: "snack",
        maturity,
        ...ingredients,
        produces: [{ port: "out", product: localReferenceId("p", "snack") }],
        params: {},
        nodes,
        outputs: { out: { from: "serve" } },
      },
      parents: [],
      lock: {},
    });
    const target = `sha-256:${"a".repeat(64)}`;
    const checked: Promise<unknown>[] = [];
    const saved: Promise<unknown>[] = [];
    const { user } = renderAt("/recipes/snack/edit", {
      "GET /api/v1/recipes/snack": () =>
        json({ ref: "snack", target, seq: 1, updatedAt: "2026-12-20T00:00:00.000Z", version }),
      "POST /api/v1/recipes/snack/check": (request) => {
        checked.push(request.json());
        return json({ issues: [], findings: [] });
      },
      "POST /api/v1/recipes/snack/versions": (request) => {
        saved.push(request.json());
        return json({ id: `sha-256:${"b".repeat(64)}`, seq: 2 }, 201);
      },
    });

    await user.click(await screen.findByRole("button", { name: "Delete Step 2 (Slice it.)" }));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Delete Step 2 (Slice it.)" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(saved).toHaveLength(1);
    });

    const original = { ...version, parents: [target] };
    const deleted = { ...original, implementation: { ...original.implementation, nodes: remaining } };
    const drafts = (await Promise.all(checked)).map((body) => Version.parse(body));
    // Strict Mode may repeat a check. Keep every transition, including the undo.
    const changes = drafts.filter((draft, index) => !isDeepStrictEqual(draft, drafts[index - 1]));
    expect(changes).toEqual([original, deleted, original, deleted]);
    expect(Version.parse(await saved[0])).toEqual(deleted);
  },
);
