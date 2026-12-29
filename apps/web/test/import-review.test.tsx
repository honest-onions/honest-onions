// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { json, renderAt } from "./render.tsx";

const pages = [
  {
    id: "8",
    lines: [
      { source: "Black beans", text: "Black beans" },
      { source: "? g SCAN", text: null, amount: null },
      { source: "Stir.", text: "Stir." },
    ],
  },
];

test("reviewing a local capture sends only corrected lines on acceptance and links to the resulting recipe", async () => {
  const submissions: unknown[] = [];
  const { user, requests } = renderAt("/import", {
    "GET /api/v1/imports/reviews": () =>
      json([{ id: "sample", title: "Black beans", kind: "photo", retrieved: "2026-12-20" }]),
    "GET /api/v1/imports/sample/review": () => json(pages),
    "POST /api/v1/imports/sample/review": async (request) => {
      submissions.push(await request.json());
      return submissions.length === 1 ? json({ status: 503 }, 503) : json({ ref: "black-beans", title: "Black beans" });
    },
  });
  await user.click(await screen.findByRole("link", { name: "Black beans" }));
  const text = await screen.findByRole("textbox", { name: "Text on page 8, line 2" });
  await user.type(text, "beans");
  await user.type(screen.getByRole("textbox", { name: "Amount on page 8, line 2" }), "125/2 g");
  expect(submissions).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Accept" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn't save");
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await user.click(screen.getByRole("button", { name: "Accept" }));
  expect((await screen.findByRole("link", { name: "Black beans" })).getAttribute("href")).toBe("/recipes/black-beans");
  const lines = [
    { pageId: "8", line: 1, text: "Black beans" },
    { pageId: "8", line: 2, text: "beans", amount: "125/2 g" },
    { pageId: "8", line: 3, text: "Stir." },
  ];
  expect(submissions).toEqual([lines, lines]);
  expect(requests.filter((request) => request.startsWith("POST"))).toEqual([
    "POST /api/v1/imports/sample/review",
    "POST /api/v1/imports/sample/review",
  ]);
});

test("cancelling a review returns to Import without accepting the capture", async () => {
  const { user, requests } = renderAt("/import/pages/sample", {
    "GET /api/v1/imports/sample/review": () => json(pages),
  });
  await user.click(await screen.findByRole("button", { name: "Cancel" }));
  expect(await screen.findByRole("heading", { name: "Import" })).toBeTruthy();
  expect(requests.some((request) => request.startsWith("POST"))).toBe(false);
});

test("a missing or already reviewed import offers no way to submit edits", async () => {
  renderAt("/import/pages/missing");
  expect((await screen.findByRole("alert")).textContent).toContain("no longer waiting for review");
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
});
