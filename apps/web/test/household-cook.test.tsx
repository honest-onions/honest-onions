import "./household-environment.ts";
import { readFileSync } from "node:fs";
import { Bundle, parseStrictJson } from "@honestonions/recipe-schema";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, expect, test } from "vitest";
import { groceryHouseholds, startTestServer, type TestServer } from "../../api/test/grocery-fixture.ts";
import { localDay } from "../src/ui/serve-time.tsx";
import { renderAt } from "./render.tsx";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

test("a household can shop from a scaled Cook it started through the library", async () => {
  const staples = Bundle.parse(
    parseStrictJson(readFileSync(new URL("../../../fixtures/recipes/staples.json", import.meta.url), "utf8")),
  );
  const products = staples.products?.filter(({ slug }) =>
    ["apples-baking", "maple-syrup", "sorghum-syrup"].includes(slug),
  );
  const { app, mine, theirs, items, signUp } = await groceryHouseholds(await server.freshDatabase(), products);
  const shopper = await signUp("shopper", mine.id);
  let scheduled: Promise<Response> | undefined;
  const { user, router } = renderAt("/library", (request) => {
    request.headers.set("Cookie", mine.session);
    const response = Promise.resolve(app.request(request));
    if (request.method === "POST" && new URL(request.url).pathname === "/api/v1/cooks") scheduled = response;
    return response;
  });

  const title = "Apple-pecan bourbon-caramel pie";
  await user.click(await screen.findByRole("link", { name: title }));
  const pies = await screen.findByRole("textbox", { name: "pies" });
  await user.clear(pies);
  await user.type(pies, "2 {{pie}");
  await user.click(screen.getByRole("button", { name: "Update" }));
  await user.selectOptions(await screen.findByRole("combobox", { name: "syrup" }), "sorghum");
  // Each pie takes 3½ lb of baking apples and 2 tbsp of the selected syrup.
  const apples = "tart baking apples: 7 lb";
  const syrup = "sorghum syrup: 4 tbsp";
  await screen.findByText(syrup);
  expect(screen.getByText(apples)).toBeDefined();

  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  fireEvent.change(screen.getByLabelText("Serve at"), { target: { value: localDay(tomorrow) + "T18:00" } });
  await user.click(screen.getByRole("button", { name: "Start cooking" }));
  // Wait for the real scheduler and the route change before querying the focus screen.
  await act(async () => {
    expect((await scheduled)?.status).toBe(201);
  });
  await waitFor(() => {
    expect(router.state.location.pathname).toMatch(/^\/cooks\//);
  });
  await screen.findByRole("region", { name: "Now" });
  const cook = router.state.location.pathname;
  await user.click(screen.getByRole("link", { name: "Meal agenda" }));
  const agenda = within(await screen.findByRole("list", { name: "Scheduled meals" }));
  expect(agenda.getByRole("link", { name: title }).getAttribute("href")).toBe(cook);
  expect(agenda.getByText("pies: 2 pies")).toBeDefined();
  expect(agenda.getByText("syrup: sorghum")).toBeDefined();
  await user.click(agenda.getByRole("button", { name: "Add to grocery list for " + title }));
  await screen.findByText("Added to your grocery list.");
  await user.click(screen.getByRole("link", { name: "Grocery" }));
  const groceries = within(await screen.findByRole("region", { name: "Items" }));
  const check = groceries.getByRole("checkbox", { name: apples });
  expect(groceries.getByRole("checkbox", { name: syrup })).toBeDefined();
  expect(groceries.queryByRole("checkbox", { name: /maple/i })).toBeNull();
  await user.click(check);
  await groceries.findByRole("checkbox", { name: apples, checked: true });
  expect((await items(shopper.session)).find((item) => item.text === "tart baking apples")).toMatchObject({
    totals: ["7 lb"],
    checked: true,
    recipes: ["apple-pie"],
  });
  expect(await items(theirs.session)).toEqual([]);
});
