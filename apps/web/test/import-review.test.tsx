// @vitest-environment jsdom
import { setImmediate } from "node:timers/promises";
import { act, fireEvent, screen } from "@testing-library/react";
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

const reviewHeader = "X-Page-Review-Scope";
const scope = "a".repeat(64);
const read = "GET /api/v1/imports/sample/review";
const save = "POST /api/v1/imports/sample/review";
const correction = () => screen.findByLabelText<HTMLInputElement>("Text on page 8, line 2");
const amount = () => screen.getByLabelText<HTMLInputElement>("Amount on page 8, line 2");
const hide = () => fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
const restore = () => fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));

function review(value = scope, source = pages) {
  const response = json(source);
  response.headers.set(reviewHeader, value);
  return response;
}

test("a restored review keeps corrections private until the same account and draft are confirmed", async () => {
  const refresh = Promise.withResolvers<Response>();
  const reads: Request[] = [];
  const saves: Request[] = [];
  const { user, requests } = renderAt("/import/pages/sample", {
    [read]: (request) => {
      reads.push(request);
      return reads.length === 1 ? review() : refresh.promise;
    },
    [save]: (request) => {
      saves.push(request);
      return json({ ref: "black-beans", title: "Black beans" });
    },
  });
  await user.type(await correction(), "beans");
  await user.type(amount(), "20 g");
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: false }));
  expect(reads).toHaveLength(1);
  expect(amount().value).toBe("20 g");
  const accept = screen.getByRole("button", { name: "Accept" });
  act(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(screen.queryByText("? g SCAN")).toBeNull();
    expect(screen.queryByDisplayValue("beans")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    fireEvent.click(accept);
  });
  expect(reads).toHaveLength(1);
  restore();
  expect(reads).toHaveLength(2);
  expect(reads[1]?.cache).toBe("no-store");
  expect(screen.queryByText("? g SCAN")).toBeNull();
  expect(screen.queryByRole("form", { name: "Review pages" })).toBeNull();

  refresh.resolve(review());
  expect((await correction()).value).toBe("beans");
  expect(amount().value).toBe("20 g");
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Accept" }));
  await screen.findByRole("link", { name: "Black beans" });
  expect(saves).toHaveLength(1);
  expect(saves[0]?.headers.get(reviewHeader)).toBe(scope);
  expect(saves[0]?.redirect).toBe("error");
  expect(saves[0]?.mode).toBe("same-origin");
  expect(await saves[0]?.json()).toContainEqual({ pageId: "8", line: 2, text: "beans", amount: "20 g" });
});

test.each(["changed account", "changed source", "unscoped"])(
  "history checks the review before reusing corrections (%s)",
  async (change) => {
    let first = true;
    const { user, requests } = renderAt("/import/pages/sample", {
      [read]: () => {
        if (first) {
          first = false;
          return change === "unscoped" ? json(pages) : review();
        }
        if (change === "unscoped") return json(pages);
        if (change === "changed account") return review("b".repeat(64));
        const next = structuredClone(pages);
        next[0]!.lines[0]!.source = "Different source";
        return review(scope, next);
      },
    });
    await user.type(await correction(), "private correction");
    hide();
    restore();
    expect((await correction()).value).toBe("");
    expect(screen.queryByDisplayValue("private correction")).toBeNull();
    expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
  },
);

test.each(["browser history", "Library then Back"])(
  "a late acceptance cannot reveal a receipt or submit again after a failed check via %s",
  async (visit) => {
    const reply = Promise.withResolvers<Response>();
    const saves: Request[] = [];
    let pending = true;
    const { user, requests, router } = renderAt("/import/pages/sample", {
      [read]: () => (pending ? review() : json({ status: 404 }, 404)),
      [save]: (request) => {
        saves.push(request);
        return reply.promise;
      },
    });
    await user.type(await correction(), "beans");
    await user.type(amount(), "20 g");
    await user.click(screen.getByRole("button", { name: "Accept" }));
    pending = false;
    if (visit === "browser history") {
      hide();
      expect(saves[0]?.signal.aborted).toBe(true);
      restore();
    } else {
      await act(async () => {
        await router.navigate("/library");
        expect(saves[0]?.signal.aborted).toBe(true);
        await router.navigate(-1);
      });
    }
    expect((await screen.findByRole("alert")).textContent).toContain("no longer waiting");
    await act(async () => {
      reply.resolve(json({ ref: "black-beans", title: "Black beans" }));
      await setImmediate();
    });
    expect(screen.queryByText("Black beans")).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(requests.filter((line) => line.startsWith("POST"))).toEqual([save]);
  },
);

test("a failed refresh keeps corrections hidden for an explicit read-only retry", async () => {
  let reads = 0;
  const { user, requests } = renderAt("/import/pages/sample", {
    [read]: () => (++reads === 2 ? json({ status: 503 }, 503) : review()),
  });
  await user.type(await correction(), "my corrections");
  await user.click(screen.getByLabelText("Text only"));
  hide();
  restore();
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByDisplayValue("my corrections")).toBeNull();
  expect(screen.queryByText("? g SCAN")).toBeNull();
  await user.click(retry);
  expect((await correction()).value).toBe("my corrections");
  expect(screen.getByLabelText<HTMLInputElement>("Text only").checked).toBe(true);
  expect(reads).toBe(3);
  expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
});

test("a scope refusal on acceptance hides the old transcription and edits", async () => {
  const { user, requests } = renderAt("/import/pages/sample", {
    [read]: () => review(),
    [save]: () => json({ status: 409 }, 409),
  });
  await user.type(await correction(), "private correction");
  await user.type(amount(), "20 g");
  await user.click(screen.getByRole("button", { name: "Accept" }));
  expect((await screen.findByRole("alert")).textContent).toContain("account changed");
  expect(screen.queryByText("? g SCAN")).toBeNull();
  expect(screen.queryByDisplayValue("private correction")).toBeNull();
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  expect(requests.filter((line) => line.startsWith("POST"))).toEqual([save]);
});

test("a malformed review scope never enables an unguarded save", async () => {
  const { requests } = renderAt("/import/pages/sample", { [read]: () => review("bad") });
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("? g SCAN")).toBeNull();
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
});

test("Library then Back hides the review and checks access before restoring corrections", async () => {
  const refresh = Promise.withResolvers<Response>();
  let reads = 0;
  const { user, router, requests } = renderAt("/import/pages/sample", {
    [read]: () => (++reads === 1 ? review() : refresh.promise),
  });
  await user.type(await correction(), "beans");
  await user.type(amount(), "20 g");
  const accept = screen.getByRole("button", { name: "Accept" });
  await act(async () => {
    await router.navigate("/import/pages/sample#source");
  });
  expect(reads).toBe(1);
  expect(amount().value).toBe("20 g");
  await act(async () => {
    await router.navigate("/library");
    expect(screen.queryByText("? g SCAN")).toBeNull();
    fireEvent.click(accept);
    await router.navigate(-1);
  });
  expect(router.state.location.pathname).toBe("/import/pages/sample");
  expect(reads).toBe(2);
  expect(screen.queryByText("? g SCAN")).toBeNull();
  expect(screen.queryByDisplayValue("20 g")).toBeNull();
  refresh.resolve(review());
  expect((await correction()).value).toBe("beans");
  expect(amount().value).toBe("20 g");
  expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
});

test("Cancel then Back in the same render discards corrections without accepting them", async () => {
  const { user, router, requests } = renderAt("/import/pages/sample", {
    [read]: () => review(),
  });
  await user.type(await correction(), "cancelled edit");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await router.navigate(-1);
  });
  expect(router.state.location.pathname).toBe("/import/pages/sample");
  expect((await correction()).value).toBe("");
  expect(requests.filter((line) => line === read)).toHaveLength(2);
  expect(requests.some((line) => line.startsWith("POST"))).toBe(false);
});
