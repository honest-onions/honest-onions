// @vitest-environment jsdom
import { localReferenceId, FORMAT, Version } from "@honestonions/recipe-schema";
import { act, screen, waitFor, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { draftOn, withAmount, withEdge, withNode } from "../src/ui/draft.ts";
import { json, renderAt } from "./render.tsx";

const version = Version.parse({
  format: FORMAT,
  implementation: {
    id: "toast",
    name: "Toast",
    params: {},
    produces: [{ port: "out", product: localReferenceId("p", "toast") }],
    nodes: [
      { id: "bread", kind: "input", product: localReferenceId("p", "bread"), qty: "60 g" },
      { id: "brown", kind: "op", technique: localReferenceId("t", "toast"), in: ["bread"], text: "Toast the bread." },
      { id: "serve", kind: "op", technique: localReferenceId("t", "serve"), in: ["brown"], text: "Serve it." },
    ],
    outputs: { out: { from: "serve" } },
  },
  parents: [],
  lock: {},
});
const target = `sha-256:${"a".repeat(64)}`;
const initial = draftOn(version, target);

const diagnostics = (label: string) =>
  json({
    issues: [`${label} recipe issue`],
    findings: [{ rule: "r1", severity: "warning", at: "toast/brown", message: `${label} step finding` }],
  });

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const nodeOf = (draft: unknown, id: string) => Version.parse(draft).implementation.nodes.find((node) => node.id === id);

function expectAbsent(label: string) {
  expect.soft(screen.queryByText(`${label} step finding`)).toBeNull();
  expect.soft(screen.queryByText(`${label} recipe issue`)).toBeNull();
}

async function open() {
  const check = vi.fn<(draft: unknown) => Response | Promise<Response>>(() => diagnostics("Initial"));
  const { user } = renderAt("/recipes/toast/edit", {
    "GET /api/v1/recipes/toast": () =>
      json({ ref: "toast", target, seq: 1, updatedAt: "2026-12-20T00:00:00.000Z", version }),
    "POST /api/v1/recipes/toast/check": async (request) => check(await request.json()),
  });
  const step = within(await screen.findByRole("region", { name: "Step 1 (toast)" }));
  expect(await step.findByText("Initial step finding")).toBeDefined();
  expect(within(screen.getByRole("region", { name: "Problems" })).getByText("Initial recipe issue")).toBeDefined();
  expect(check).toHaveBeenLastCalledWith(initial);
  return { user, check: check.mockClear() };
}

test.each(["HTTP error", "network error"])(
  "after a failed check (%s), only the next successful edit shows diagnostics",
  async (failure) => {
    const { user, check } = await open();
    const added = withNode(initial, {
      id: "step",
      kind: "op",
      technique: localReferenceId("t", "combine"),
      text: "New step",
    });
    check.mockImplementation((draft) => {
      const bread = nodeOf(draft, "bread");
      if (bread?.kind === "input" && bread.qty === "80 g") return diagnostics("Updated");
      return failure === "HTTP error" ? json({ status: 500 }, 500) : Promise.reject(new TypeError("offline"));
    });
    await user.click(button("Add a step"));
    await waitFor(() => {
      expect(check).toHaveBeenLastCalledWith(added);
    });
    expectAbsent("Initial");
    expect(button("Save").disabled).toBe(false);

    await user.click(await screen.findByRole("button", { name: "Advanced amount for bread" }));
    const amount = screen.getByRole("textbox", { name: "Amount of bread" });
    await user.clear(amount);
    await user.type(amount, "lots");
    await user.tab();
    expect(screen.getByRole("alert").textContent).toBe("That isn't a quantity we understand.");
    expect(button("Save").disabled).toBe(true);
    for (const [draft] of check.mock.calls) expect(draft).toEqual(added);
    expectAbsent("Initial");

    await user.clear(amount);
    await user.type(amount, "80 g");
    await user.tab();
    expect(await screen.findByText("Updated step finding")).toBeDefined();
    expect(screen.getByText("Updated recipe issue")).toBeDefined();
    expect(check).toHaveBeenLastCalledWith(withAmount(added, "bread", "80 g"));
    expect(button("Save").disabled).toBe(false);

    await user.click(button("Undo"));
    await waitFor(() => {
      expect(check).toHaveBeenLastCalledWith(added);
    });
    expectAbsent("Updated");
    expectAbsent("Initial");
  },
);

test("a pending check leaves live recipe graph problems visible and cannot replace the check after undo", async () => {
  const { user, check } = await open();
  const cycle = Promise.withResolvers<string>();
  const restored = Promise.withResolvers<string>();
  check.mockImplementation((draft) => {
    const brown = nodeOf(draft, "brown");
    const pending = brown?.kind === "op" && brown.in?.includes("serve") ? cycle : restored;
    return pending.promise.then(diagnostics);
  });

  await user.selectOptions(screen.getByRole("combobox", { name: "Add an input to Step 1 (toast)" }), "serve");
  await waitFor(() => {
    expect(check).toHaveBeenLastCalledWith(withEdge(initial, "serve", "brown"));
  });
  expect(screen.getByText(/cycle among/)).toBeDefined();
  expect(button("Save").disabled).toBe(true);
  expectAbsent("Initial");

  await user.click(button("Undo"));
  await waitFor(() => {
    expect(check).toHaveBeenLastCalledWith(initial);
  });
  expect(screen.queryByText(/cycle among/)).toBeNull();
  expectAbsent("Initial");

  await act(async () => {
    restored.resolve("Restored");
    await restored.promise;
  });
  expect(await screen.findByText("Restored step finding")).toBeDefined();
  await act(async () => {
    cycle.resolve("Late");
    await cycle.promise;
  });
  expect(screen.getByText("Restored step finding")).toBeDefined();
  expect(screen.getByText("Restored recipe issue")).toBeDefined();
  expectAbsent("Late");
});
