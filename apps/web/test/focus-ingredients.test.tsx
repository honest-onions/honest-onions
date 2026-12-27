// @vitest-environment jsdom
import { screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { json, renderAt } from "./render.tsx";

test("advancing past two amounts of sugar leaves only the next step's ingredients", async () => {
  const steps = [
    {
      node: "mix",
      text: "Mix the batter.",
      recipe: null,
      ingredients: [
        { name: "sugar", amount: "1 tbsp" },
        { name: "flour", amount: "10 g" },
        { name: "sugar", amount: "5 g" },
      ],
    },
    { node: "finish", text: "Top with berries.", recipe: null, ingredients: [{ name: "berries", amount: "½ cup" }] },
  ];
  const { user } = renderAt("/cooks/c1", {
    "GET /api/v1/cooks/c1": () =>
      json({
        id: "c1",
        ref: "batter",
        title: "Batter",
        serveBy: "2026-12-20T18:00:00.000Z",
        timeline: { tasks: [], issues: [] },
        events: [],
        steps,
      }),
    "POST /api/v1/cooks/c1/events": () => json({ id: "e1" }, 201),
  });

  const now = within(await screen.findByRole("region", { name: "Now" }));
  const ingredients = () => now.getAllByRole("listitem").map((row) => row.textContent);
  expect(ingredients()).toEqual(["sugar: 1 tbsp", "flour: 10 g", "sugar: 5 g"]);
  await user.click(now.getByRole("button", { name: "Next" }));
  await now.findByText("Top with berries.");
  expect(ingredients()).toEqual(["berries: ½ cup"]);
});
