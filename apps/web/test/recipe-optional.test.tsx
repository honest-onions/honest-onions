// @vitest-environment jsdom
import { localReferenceId } from "@honestonions/recipe-schema";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, test } from "vitest";
import { json, renderAt } from "./render.tsx";

test("one ingredient switch changes the view, grocery list and Cook together", async () => {
  const posted: unknown[] = [];
  const { user } = renderAt("/recipes/pie?choose=syrup%3Dmaple&param=pies%3D2", {
    "GET /api/v1/recipes/pie/view": (request) => {
      const picks = new URL(request.url).searchParams.getAll("choose");
      const option = (path: string, label: string) => ({
        path,
        option: picks.includes(path + "=include") ? "include" : "omit",
        options: ["omit", "include"],
        by: "cook",
        optional: { label, group: "nuts" },
      });
      const included = picks.includes("nuts=include");
      return json({
        ref: "pie",
        target: "sha-256:pie",
        title: "Pie",
        maturity: "L3",
        params: [],
        card: "Pie",
        expanded: included ? "With nuts" : "Plain",
        choices: [
          option("nuts", "Walnuts"),
          option("chop", "Chop the walnuts"),
          option("fold", "Fold in the nuts"),
          { path: "syrup", options: ["maple", "sorghum"], option: "maple", by: "cook" },
        ],
        graph: null,
        issues: [],
        shopping: included
          ? [{ product: localReferenceId("p", "nuts"), name: "Walnuts", totals: ["10 g"], unquantified: [] }]
          : [],
        optionalShopping: included ? [] : [{ path: "nuts", name: "Walnuts" }],
      });
    },
    "POST /api/v1/grocery/from-recipe": async (request) => {
      posted.push(await request.json());
      return json({ ids: ["nuts"] }, 201);
    },
    "POST /api/v1/cooks": async (request) => {
      posted.push(await request.json());
      return json({ status: 500 }, 500);
    },
  });
  const toggle = () => screen.findByRole<HTMLInputElement>("checkbox", { name: "Include Walnuts" });
  expect((await toggle()).checked).toBe(false);
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  expect(screen.getByRole("heading", { name: "Left out" })).toBeTruthy();
  expect(screen.getByText("Chop the walnuts")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Optional (not included)" })).toBeTruthy();
  await user.click(await toggle());
  await screen.findByText("Walnuts: 10 g");
  expect((await toggle()).checked).toBe(true);
  expect(screen.queryByText("Left out")).toBeNull();
  expect(screen.queryByText("Optional (not included)")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Add to grocery list" }));
  await screen.findByText("Added to your grocery list.");
  fireEvent.change(screen.getByLabelText("Serve at"), { target: { value: "2027-01-01T18:15" } });
  await user.click(screen.getByRole("button", { name: "Start cooking" }));
  const selection = {
    ref: "pie",
    params: { pies: "2" },
    choose: { syrup: "maple", nuts: "include", chop: "include", fold: "include" },
  };
  await waitFor(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[0]).toEqual(selection);
  expect(posted[1]).toMatchObject(selection);
  await user.click(await toggle());
  await screen.findByText("Plain");
  expect((await toggle()).checked).toBe(false);
  expect(screen.getByText("Fold in the nuts")).toBeTruthy();
});

test("separate sub-recipes retain their own selections, including old partial URLs", async () => {
  const { user, router } = renderAt("/recipes/pie?choose=base%2Fnuts%3Dinclude", {
    "GET /api/v1/recipes/pie/view": (request) => {
      const picks = new URL(request.url).searchParams.getAll("choose");
      const choices = ["base", "filling"].flatMap((part) =>
        ["nuts", "mix"].map((id) => {
          const path = part + "/" + id;
          return {
            path,
            option: picks.includes(path + "=include") ? "include" : "omit",
            options: ["omit", "include"],
            by: "cook",
            optional: { label: (id === "nuts" ? "Walnuts" : "Mix") + " (" + part + ")", group: part + "/nuts" },
          };
        }),
      );
      return json({
        ref: "pie",
        title: "Pie",
        target: "sha-256:pie",
        maturity: "L3",
        params: [],
        choices,
        graph: null,
        card: "Pie",
        expanded: "Optional additions",
        issues: [],
        shopping: [],
      });
    },
  });
  const base = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Include Walnuts (base)" });
  expect(base.indeterminate).toBe(true);
  await user.click(screen.getByRole("checkbox", { name: "Include Walnuts (filling)" }));
  await waitFor(() => {
    expect(new URLSearchParams(router.state.location.search).getAll("choose")).toEqual([
      "base/nuts=include",
      "filling/nuts=include",
      "filling/mix=include",
    ]);
  });
});

test("one garnish selector supports omission, old include links and named options for groceries and a Cook", async () => {
  const posted: unknown[] = [];
  const ref = "chocolate-pots-de-creme";
  const { user, router } = renderAt("/recipes/" + ref + "?choose=garnish%3Dinclude", {
    ["GET /api/v1/recipes/" + ref + "/view"]: (request) => {
      const picked = new URL(request.url).searchParams.get("choose")?.split("=")[1] ?? "omit";
      const option = picked === "include" ? "cocoa" : picked;
      return json({
        ref,
        target: "sha-256:pots",
        title: "Chocolate pots",
        maturity: "L3",
        params: [],
        card: "Pots",
        expanded: option === "omit" ? "Plain" : "With " + option,
        choices: [
          {
            path: "garnish",
            options: ["omit", "cocoa", "shavings"],
            option,
            by: "cook",
            optional: { label: "garnish", group: "garnish" },
          },
        ],
        graph: null,
        issues: [],
        shopping: [],
      });
    },
    "POST /api/v1/grocery/from-recipe": async (request) => {
      posted.push(await request.json());
      return json({ ids: ["shavings"] }, 201);
    },
    "POST /api/v1/cooks": async (request) => {
      posted.push(await request.json());
      return json({ status: 500 }, 500);
    },
  });
  const garnish = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "garnish" });
  await screen.findByText("With cocoa");
  expect(garnish().value).toBe("cocoa");
  expect(screen.queryByRole("checkbox")).toBeNull();
  await user.selectOptions(garnish(), "omit");
  await screen.findByText("Plain");
  expect(screen.getByText("Left out")).toBeTruthy();
  await user.selectOptions(garnish(), "shavings");
  await screen.findByText("With shavings");
  expect(screen.queryByText("Left out")).toBeNull();
  expect(new URLSearchParams(router.state.location.search).getAll("choose")).toEqual(["garnish=shavings"]);
  await user.click(screen.getByRole("button", { name: "Add to grocery list" }));
  await screen.findByText("Added to your grocery list.");
  fireEvent.change(screen.getByLabelText("Serve at"), { target: { value: "2027-01-01T18:15" } });
  await user.click(screen.getByRole("button", { name: "Start cooking" }));
  await waitFor(() => {
    expect(posted).toHaveLength(2);
  });
  const selection = { ref, params: {}, choose: { garnish: "shavings" } };
  expect(posted[0]).toEqual(selection);
  expect(posted[1]).toMatchObject(selection);
});

test("switching toppings resets only the previous branch's picks in both directions", async () => {
  const kept = ["base/flavor=rich", "topping_extra/flavor=rich"];
  const query = new URLSearchParams({ param: "servings=2" });
  for (const pick of [...kept, "topping=homemade", "topping/flavor=rich", "topping/flavor/mix=include"])
    query.append("choose", pick);
  const { user, router } = renderAt("/recipes/dessert?" + query.toString(), {
    "GET /api/v1/recipes/dessert/view": (request) => {
      const picks = new URL(request.url).searchParams.getAll("choose");
      const topping = picks.includes("topping=other") ? "other" : "homemade";
      const options = topping === "other" ? ["cold", "warm"] : ["light", "rich"];
      const flavor = picks.find((pick) => pick.startsWith("topping/flavor="))?.split("=")[1] ?? options[0]!;
      const valid = options.includes(flavor);
      return json({
        ref: "dessert",
        target: "sha-256:dessert",
        title: "Dessert",
        maturity: "L3",
        params: [],
        card: "Dessert",
        expanded: topping + " " + flavor,
        choices: [
          {
            path: "topping",
            options: ["omit", "homemade", "other"],
            option: topping,
            by: "cook",
            optional: { label: "topping", group: "topping" },
          },
          ...(valid ? [{ path: "topping/flavor", options, option: flavor, by: "cook" }] : []),
        ],
        graph: null,
        issues: valid ? [] : ["unknown flavor"],
        shopping: [],
      });
    },
  });
  const picks = () => new URLSearchParams(router.state.location.search).getAll("choose");
  await screen.findByText("homemade rich");
  await user.selectOptions(screen.getByRole("combobox", { name: "topping" }), "other");
  expect(picks()).toEqual([...kept, "topping=other"]);
  await screen.findByText("other cold");
  await user.selectOptions(screen.getByRole("combobox", { name: "topping/flavor" }), "warm");
  await screen.findByText("other warm");
  await user.selectOptions(screen.getByRole("combobox", { name: "topping" }), "homemade");
  await screen.findByText("homemade light");
  expect(picks()).toEqual([...kept, "topping=homemade"]);
  expect(new URLSearchParams(router.state.location.search).get("param")).toBe("servings=2");
});
