// @vitest-environment jsdom
import { FORMAT, localReferenceId } from "@honestonions/recipe-schema";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, test } from "vitest";
import { json, renderAt } from "./render.tsx";

const types = [
  { slug: "oven", name: "Oven", holds: 2 },
  { slug: "grill", name: "Grill" },
  { slug: "food-processor", name: "Food processor" },
  { slug: "aluminum-foil", name: "Foil", consumable: true },
].map((type) => ({ ...type, id: localReferenceId("e", type.slug), unattended: false }));
const oven = localReferenceId("e", "oven");
const processor = localReferenceId("e", "food-processor");
const snapshot = {
  format: FORMAT,
  id: "typical-us-apartment",
  name: "Typical US apartment kitchen",
  items: [{ type: oven, holds: 1, unattended: false, note: "Small" }],
};
const path = "/api/v1/household/kitchen";
const revision = "882a626b-2c78-4393-98a6-808c06cb5afa";

function setup(load: () => Response, save: () => Response | Promise<Response>) {
  const confirmed: unknown[] = [];
  const cooks: unknown[] = [];
  const { user, requests } = renderAt("/recipes/pie?choose=syrup%3Dmaple", {
    "GET /api/v1/recipes/pie/view": (request) => {
      const honey = new URL(request.url).searchParams.get("choose") === "syrup=honey";
      return json({
        ref: "pie",
        target: "sha-256:pie",
        title: "Pie",
        maturity: "L2",
        params: [],
        choices: [{ path: "syrup", options: ["maple", "honey"], option: honey ? "honey" : "maple", by: "cook" }],
        expanded: "Make pie.",
        card: "Pie",
        graph: null,
        shopping: [],
        issues: [],
        equipment: honey ? [[oven]] : [[oven, localReferenceId("e", "grill")], [processor]],
      });
    },
    [`GET ${path}`]: load,
    [`PUT ${path}`]: async (request) => {
      confirmed.push(await request.json());
      return save();
    },
    "POST /api/v1/cooks": async (request) => {
      cooks.push(await request.json());
      return json({ id: "c1" }, 201);
    },
  });
  const edit = async () => user.click(await screen.findByRole("button", { name: "Edit household kitchen" }));
  const confirm = async () => user.click(screen.getByRole("button", { name: "Confirm kitchen" }));
  return { user, requests, confirmed, cooks, edit, confirm };
}

test("edits the template on demand and waits for household confirmation before scheduling the chosen recipe", async () => {
  const pending = Promise.withResolvers<Response>();
  const { user, requests, confirmed, cooks, edit, confirm } = setup(
    () => json({ revision: null, snapshot, types }),
    () => pending.promise,
  );
  const serve = "2026-12-29T18:00";
  fireEvent.change(await screen.findByLabelText("Serve at"), { target: { value: serve } });
  expect(requests).not.toContain(`GET ${path}`);
  await edit();
  await screen.findByText("Typical US apartment kitchen");
  expect(screen.getByText("Oven available")).toBeDefined();
  expect(screen.queryByText("Missing Grill")).toBeNull();
  expect(screen.getByText("Missing Food processor")).toBeDefined();
  expect(screen.queryByRole("option", { name: "Foil" })).toBeNull();
  await user.selectOptions(screen.getByLabelText("Equipment to add"), processor);
  await user.click(screen.getByRole("button", { name: "Add item" }));
  expect(screen.getByText("Food processor available")).toBeDefined();
  fireEvent.change(screen.getByLabelText("Oven count"), { target: { value: "2" } });
  expect(confirmed).toEqual([]);
  await confirm();
  await waitFor(() => {
    expect(confirmed).toEqual([
      {
        expected: null,
        snapshot: { ...snapshot, items: [{ ...snapshot.items[0], count: 2 }, { type: processor }] },
      },
    ]);
  });
  await confirm();
  expect(confirmed).toHaveLength(1);
  expect(cooks).toEqual([]);
  pending.resolve(json({ revision }));
  await screen.findByText("Household kitchen saved.");
  expect(screen.getByLabelText("Serve at")).toHaveProperty("value", serve);
  await user.click(screen.getByRole("button", { name: "Start cooking" }));
  await waitFor(() => {
    expect(cooks).toEqual([
      { ref: "pie", choose: { syrup: "maple" }, params: {}, serveBy: new Date(serve).toISOString() },
    ]);
  });
});

test("a stale edit keeps the draft and can be cancelled to reload the newer household inventory", async () => {
  let count = 2;
  const { user, confirmed, edit, confirm } = setup(
    () => json({ revision, snapshot: { ...snapshot, items: [{ type: oven, count }] }, types }),
    () => json({ status: 409 }, 409),
  );
  await edit();
  fireEvent.change(await screen.findByLabelText("Oven count"), { target: { value: "3" } });
  count = 4;
  await confirm();
  expect((await screen.findByRole("alert")).textContent).toContain("changed");
  expect(confirmed).toEqual([{ expected: revision, snapshot: { ...snapshot, items: [{ type: oven, count: 3 }] } }]);
  expect(screen.getByLabelText("Oven count")).toHaveProperty("value", "3");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await edit();
  expect(await screen.findByLabelText("Oven count")).toHaveProperty("value", "4");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(confirmed).toHaveLength(1);
});

test("a failed read shows no editable fallback and leaves cooking available after cancellation", async () => {
  const { user, edit, confirmed } = setup(
    () => json({ status: 500 }, 500),
    () => json({ revision }),
  );
  await edit();
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "Confirm kitchen" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Start cooking" })).toBeDefined();
  expect(confirmed).toEqual([]);
});

test("changing a recipe choice refreshes requirements without discarding the kitchen draft", async () => {
  const { user, edit, confirmed } = setup(
    () => json({ revision, snapshot, types }),
    () => json({ revision }),
  );
  await edit();
  await screen.findByText("Missing Food processor");
  fireEvent.change(screen.getByLabelText("Oven count"), { target: { value: "3" } });
  await user.selectOptions(screen.getByLabelText("syrup"), "honey");
  await screen.findByDisplayValue("honey");
  expect(screen.getByLabelText("Oven count")).toHaveProperty("value", "3");
  expect(screen.getByText("Oven available")).toBeDefined();
  expect(screen.queryByText("Missing Food processor")).toBeNull();
  expect(confirmed).toEqual([]);
});
