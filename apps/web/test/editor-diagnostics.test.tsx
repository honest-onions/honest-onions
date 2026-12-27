// @vitest-environment jsdom
import { FORMAT, Version } from "@honestonions/recipe-schema";
import { act, screen, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { json, renderAt } from "./render.tsx";

const version = Version.parse({
  format: FORMAT,
  implementation: {
    id: "toast",
    name: "Toast",
    params: {},
    produces: [{ port: "out", product: "toast" }],
    nodes: [
      { id: "bread", kind: "input", product: "bread", qty: "60 g" },
      { id: "brown", kind: "op", technique: "toast", in: ["bread"], text: "Toast the bread." },
      { id: "serve", kind: "op", technique: "serve", in: ["brown"], text: "Serve it." },
    ],
    outputs: { out: { from: "serve" } },
  },
  parents: [],
  lock: {},
});

const diagnostics = (label: string) =>
  json({
    issues: [`${label} recipe issue`],
    findings: [{ rule: "r1", severity: "warning", at: "toast/brown", message: `${label} step finding` }],
  });

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

function expectAbsent(label: string) {
  expect.soft(screen.queryByText(`${label} step finding`)).toBeNull();
  expect.soft(screen.queryByText(`${label} recipe issue`)).toBeNull();
}

async function open() {
  const target = `sha-256:${"a".repeat(64)}`;
  const check = vi.fn<() => Response | Promise<Response>>(() => diagnostics("Initial"));
  const { user } = renderAt("/recipes/toast/edit", {
    "GET /api/v1/recipes/toast": () =>
      json({ ref: "toast", target, seq: 1, updatedAt: "2026-12-20T00:00:00.000Z", version }),
    "POST /api/v1/recipes/toast/check": check,
  });
  const step = within(await screen.findByRole("region", { name: "brown" }));
  expect(await step.findByText("Initial step finding")).toBeDefined();
  expect(within(screen.getByRole("region", { name: "Problems" })).getByText("Initial recipe issue")).toBeDefined();
  return { user, check: check.mockClear() };
}

test.each(["HTTP error", "network error"])(
  "after a failed check (%s), only the next successful edit shows diagnostics",
  async (failure) => {
    const { user, check } = await open();
    check.mockImplementationOnce(() =>
      failure === "HTTP error" ? json({ status: 500 }, 500) : Promise.reject(new TypeError("offline")),
    );
    await user.click(button("Add a step"));
    expect(check).toHaveBeenCalledTimes(1);
    expectAbsent("Initial");
    expect(button("Save").disabled).toBe(false);

    const amount = screen.getByRole("textbox", { name: "Amount of bread" });
    await user.clear(amount);
    await user.type(amount, "lots");
    await user.tab();
    expect(screen.getByRole("alert").textContent).toBe("That isn't a quantity we understand.");
    expect(button("Save").disabled).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);

    check.mockReturnValueOnce(diagnostics("Updated"));
    await user.clear(amount);
    await user.type(amount, "80 g");
    await user.tab();
    expect(await screen.findByText("Updated step finding")).toBeDefined();
    expect(screen.getByText("Updated recipe issue")).toBeDefined();
    expect(button("Save").disabled).toBe(false);

    check.mockReturnValueOnce(json({ status: 500 }, 500));
    await user.click(button("Undo"));
    expect(check).toHaveBeenCalledTimes(3);
    expectAbsent("Updated");
  },
);

test("a pending check leaves live recipe graph problems visible and cannot replace the check after undo", async () => {
  const { user, check } = await open();
  const cycle = Promise.withResolvers<Response>();
  const restored = Promise.withResolvers<Response>();
  check.mockReturnValueOnce(cycle.promise).mockReturnValueOnce(restored.promise);

  await user.selectOptions(screen.getByRole("combobox", { name: "Add an input to brown" }), "serve");
  expect(check).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/cycle among/)).toBeDefined();
  expect(button("Save").disabled).toBe(true);
  expectAbsent("Initial");

  await user.click(button("Undo"));
  expect(check).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/cycle among/)).toBeNull();
  expectAbsent("Initial");

  await act(async () => {
    restored.resolve(diagnostics("Restored"));
    await restored.promise;
  });
  expect(await screen.findByText("Restored step finding")).toBeDefined();
  await act(async () => {
    cycle.resolve(diagnostics("Late"));
    await cycle.promise;
  });
  expect(screen.getByText("Restored step finding")).toBeDefined();
  expect(screen.getByText("Restored recipe issue")).toBeDefined();
  expectAbsent("Late");
});
