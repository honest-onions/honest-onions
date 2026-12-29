// @vitest-environment jsdom
import { act, fireEvent, screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { agendaInterval } from "../src/pages/agenda.tsx";
import { json, renderAt } from "./render.tsx";

const path = "/agenda?from=2026-03-08&to=2026-03-08";
const start = new Date(2026, 2, 8).toISOString();
const until = new Date(2026, 2, 9).toISOString();
const empty = "No meals scheduled for these dates.";

const pie = {
  id: "00000000-0000-4000-8000-000000000001",
  ref: "apple-pie",
  version: `sha-256:${"a".repeat(64)}`,
  title: "Original apple pie",
  serveBy: start,
  params: { milk: "1/2 [cup_us]" },
  amounts: { milk: "½ cup" },
  choose: { syrup: "maple" },
};

const soup = {
  ...pie,
  id: "00000000-0000-4000-8000-000000000002",
  ref: "soup",
  version: `sha-256:${"b".repeat(64)}`,
  title: "Soup",
  params: {},
  amounts: {},
  choose: {},
};

test("local midnight through the next midnight uses calendar boundaries", () => {
  expect(agendaInterval("2026-03-08", "2026-03-08")).toEqual({
    from: start,
    until,
  });
  expect(agendaInterval("2026-11-01", "2026-11-01")).toEqual({
    from: new Date(2026, 10, 1).toISOString(),
    until: new Date(2026, 10, 2).toISOString(),
  });
});

test("empty dates send only the selected local interval", async () => {
  const queries: URLSearchParams[] = [];
  renderAt(path, {
    "GET /api/v1/cooks": (request) => {
      queries.push(new URL(request.url).searchParams);
      return json({ cooks: [] });
    },
  });

  await screen.findByText(empty);
  expect(queries.map((query) => Object.fromEntries(query))).toEqual([{ from: start, until }]);
});

test("simultaneous meals retain API order and link to their existing Cooks", async () => {
  const writes: string[] = [];
  const write = (request: Request) => {
    writes.push(request.url);
    return json({}, 500);
  };

  renderAt(path, {
    "GET /api/v1/cooks": () => json({ cooks: [pie, soup] }),
    "POST /api/v1/cooks": write,
    [`POST /api/v1/cooks/${pie.id}/events`]: write,
    [`POST /api/v1/cooks/${soup.id}/events`]: write,
  });

  const list = await screen.findByRole("list", { name: "Scheduled meals" });
  const links = within(list).getAllByRole("link");
  expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    [pie.title, `/cooks/${pie.id}`],
    [soup.title, `/cooks/${soup.id}`],
  ]);
  expect(within(list).getByText(pie.version)).toBeTruthy();
  expect(within(list).getByText("milk: ½ cup")).toBeTruthy();
  expect(within(list).getByText("syrup: maple")).toBeTruthy();
  expect(writes).toEqual([]);
});

test("changing dates updates the URL and browser Back restores the range", async () => {
  const { user, router } = renderAt(path, {
    "GET /api/v1/cooks": (request) =>
      json({ cooks: new URL(request.url).searchParams.get("until") === until ? [] : [pie] }),
  });

  await screen.findByText(empty);
  fireEvent.change(screen.getByLabelText("Through"), {
    target: { value: "2026-03-09" },
  });
  await user.click(screen.getByRole("button", { name: "Show meals" }));
  await screen.findByText(pie.title);
  expect(router.state.location.search).toBe("?from=2026-03-08&to=2026-03-09");

  await act(() => router.navigate(-1));
  await screen.findByText(empty);
  expect(screen.getByLabelText<HTMLInputElement>("Through").value).toBe("2026-03-08");
});

test.each(["2026-02-30", "2026-03-09", "invalid"])(
  "rejects invalid or reversed starting date %s before loading",
  async (from) => {
    let reads = 0;
    renderAt(`/agenda?from=${from}&to=2026-03-08`, {
      "GET /api/v1/cooks": () => {
        reads++;
        return json({ cooks: [] });
      },
    });
    await screen.findByText(/Choose valid dates/);
    expect(reads).toBe(0);
  },
);

test("another household in the URL cannot override the authenticated household", async () => {
  const queries: string[] = [];
  renderAt(`${path}&householdId=other&namespaceId=other`, {
    "GET /api/v1/cooks": (request) => {
      queries.push(...new URL(request.url).searchParams.keys());
      return json({ cooks: [] });
    },
  });
  await screen.findByText(empty);
  expect(queries.sort()).toEqual(["from", "until"]);
  expect(screen.queryByText(pie.title)).toBeNull();
});

test.each([
  [403, "You don't have access to this household's agenda."],
  [500, "Couldn't load the agenda. Try again."],
])("shows a %i failure separately from an empty agenda", async (status, message) => {
  renderAt(path, {
    "GET /api/v1/cooks": () => json({ status }, status),
  });
  await screen.findByText(message);
  expect(screen.queryByText(empty)).toBeNull();
  expect(screen.queryByRole("list", { name: "Scheduled meals" })).toBeNull();
});

test("adding one scheduled meal sends only its Cook id and can retry a failed request", async () => {
  const bodies: unknown[] = [];
  const { user } = renderAt(path, {
    "GET /api/v1/cooks": () => json({ cooks: [pie, soup] }),
    "POST /api/v1/grocery/from-cook": async (request) => {
      bodies.push(await request.json());
      return bodies.length === 1 ? json({}, 500) : json({ ids: ["one"] }, 201);
    },
  });
  const add = await screen.findByRole("button", { name: "Add to grocery list for Original apple pie" });
  expect(bodies).toEqual([]);
  await user.click(add);
  await screen.findByRole("alert");
  await user.click(add);
  await screen.findByText("Added to your grocery list.");
  expect(add.hasAttribute("disabled")).toBe(true);
  expect(bodies).toEqual([{ cook: pie.id }, { cook: pie.id }]);
  expect(screen.getByRole("button", { name: "Add to grocery list for Soup" })).toBeTruthy();
});

test("a Cook with no purchases does not report groceries added", async () => {
  const { user } = renderAt(path, {
    "GET /api/v1/cooks": () => json({ cooks: [pie] }),
    "POST /api/v1/grocery/from-cook": () => json({ ids: [] }, 201),
  });
  await user.click(await screen.findByRole("button", { name: /grocery list/ }));
  expect((await screen.findByRole("status")).textContent).toBe("No groceries needed for this meal.");
});

test("reschedules in local time, checks the saved serving time and refreshes the selected dates", async () => {
  const writes: unknown[] = [];
  const { user } = renderAt(path, {
    "GET /api/v1/cooks": () => json({ cooks: writes.length ? [] : [pie] }),
    [`PUT /api/v1/cooks/${pie.id}/serve-time`]: async (request: Request) => {
      writes.push(await request.json());
      return new Response(null, { status: 204 });
    },
  });
  await user.click(await screen.findByRole("button", { name: "Reschedule Original apple pie" }));
  fireEvent.change(screen.getByLabelText("Serve Original apple pie at"), { target: { value: "2026-03-09T13:15" } });
  await user.click(screen.getByRole("button", { name: "Save serving time" }));
  await screen.findByText(empty);
  expect(writes).toEqual([{ expected: start, serveBy: new Date(2026, 2, 9, 13, 15).toISOString() }]);
  expect(screen.getByRole("status").textContent).toContain("Serving time changed");
});

test("a stale meal or one with events keeps its displayed time", async () => {
  const { user } = renderAt(path, {
    "GET /api/v1/cooks": () => json({ cooks: [pie] }),
    [`PUT /api/v1/cooks/${pie.id}/serve-time`]: () => json({}, 409),
  });
  await user.click(await screen.findByRole("button", { name: "Reschedule Original apple pie" }));
  fireEvent.change(screen.getByLabelText("Serve Original apple pie at"), { target: { value: "2026-03-09T13:15" } });
  await user.click(screen.getByRole("button", { name: "Save serving time" }));
  await screen.findByText(/already has events/);
  expect(
    within(screen.getByRole("list", { name: "Scheduled meals" }))
      .getByRole("listitem")
      .querySelector("time")?.dateTime,
  ).toBe(start);
});
