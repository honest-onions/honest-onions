// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter } from "react-router";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createApiClient } from "../src/api/client.ts";
import { App } from "../src/app.tsx";
import { routes } from "../src/routes.tsx";
import { StepMedia, StepMediaContext, type StepMediaEntry, type StepMediaView } from "../src/ui/step-media.tsx";
import { json, renderAt } from "./render.tsx";

const step = {
  node: "batter/mix",
  text: "Whisk the batter.",
  ingredients: [],
  recipe: null,
};

const media = {
  url: "https://video.example.org/whisk",
  source: "Kitchen demonstrations",
  author: "Alex Example",
  license: "CC BY",
};

const linkName = "Video for this step on video.example.org (opens in a new tab) — Whisk the batter.";

function viewFor(entry: StepMediaEntry): StepMediaView {
  return new Map([["c1", new Map([[step.node, entry]])]]);
}

function renderStep(view: StepMediaView) {
  return render(
    <StepMediaContext.Provider value={view}>
      <p>{step.text}</p>
      <StepMedia cookId="c1" step={step} />
    </StepMediaContext.Provider>,
  );
}

const now = "2026-12-20T17:00:00.000Z";

const cook = {
  id: "c1",
  ref: "sponge-cake",
  version: "sha-256:cake",
  title: "Sponge Cake",
  params: {},
  choose: {},
  serveBy: "2026-12-20T18:00:00.000Z",
  now,
  mode: "jit",
  kitchen: "typical-us-apartment",
  timeline: {
    mode: "jit",
    tasks: [
      {
        node: step.node,
        start: -600,
        end: 0,
        load: 100,
        resources: ["cook"],
        kind: "step" as const,
        range: { min: 600 },
      },
    ],
    goals: { F: 0, S: 0, O: 0 },
    issues: [],
  },
  steps: [step, { node: "finish", text: "Pour into the pan.", ingredients: [], recipe: null }],
  events: [
    {
      id: "timer-1",
      type: "timer-start",
      node: step.node,
      text: null,
      at: now,
    },
  ],
};

/** Render the real Cook route with an injected view and a recording API client. */
function renderCook(view: StepMediaView, running = false) {
  const state = running
    ? { ...cook, events: [...cook.events, { id: "start", type: "step-start", node: step.node, text: null, at: now }] }
    : cook;
  const requests: string[] = [];
  const api = createApiClient((request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    requests.push(key);
    if (key === "GET /api/v1/cooks/c1") return Promise.resolve(json(state));
    if (key === "POST /api/v1/cooks/c1/events") {
      return Promise.resolve(json({ id: "event-2", at: now }, 201));
    }
    return Promise.resolve(json({ status: 404 }, 404));
  });
  const router = createMemoryRouter(routes, { initialEntries: ["/cooks/c1"] });
  const result = render(
    <StepMediaContext.Provider value={view}>
      <App api={api} router={router} />
    </StepMediaContext.Provider>,
  );
  return { ...result, requests, router, user: userEvent.setup() };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("step media", () => {
  test("keeps the written instructions when no media view is supplied", async () => {
    renderAt("/cooks/c1", { "GET /api/v1/cooks/c1": () => json(cook) });
    const current = within(await screen.findByRole("region", { name: "Now" }));
    expect(current.getByText(step.text)).toBeDefined();
    expect(current.queryByRole("link")).toBeNull();
    expect(current.getByRole("button", { name: "Next" })).toBeDefined();
  });

  test("matches both the Cook id and the expanded step node", () => {
    renderStep(
      new Map([
        ["c2", new Map([[step.node, media]])],
        ["c1", new Map([["filling/mix", media]])],
      ]),
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(step.text)).toBeDefined();
  });

  const invalid: readonly [string, StepMediaEntry][] = [
    ["an absent URL", { source: media.source, author: media.author, license: media.license }],
    ["a blank URL", { ...media, url: "   " }],
    ["a malformed URL", { ...media, url: "https://[broken" }],
    ["a relative URL", { ...media, url: "/whisk" }],
    ["a script URL", { ...media, url: "javascript:alert(1)" }],
    ["a data URL", { ...media, url: "data:text/html,hello" }],
    ["an insecure URL", { ...media, url: "http://video.example.org/whisk" }],
    ["credentials", { ...media, url: "https://user:pass@video.example.org/whisk" }],
    ["tracking parameters", { ...media, url: `${media.url}?utm_source=cook` }],
    ["a missing source", { url: media.url, author: media.author, license: media.license }],
    ["a missing author", { url: media.url, source: media.source, license: media.license }],
    ["a missing license", { url: media.url, source: media.source, author: media.author }],
    ["a blank source", { ...media, source: "  " }],
    ["a blank author", { ...media, author: "\t" }],
    ["a blank license", { ...media, license: " " }],
    ["a noncommercial license", { ...media, license: "CC BY-NC" }],
    ["a no-derivatives license", { ...media, license: "CC BY-ND" }],
    ["an unknown license", { ...media, license: "Unknown" }],
  ];

  test.each(invalid)("omits media with %s and retains the instructions", (_reason, entry) => {
    const { container } = renderStep(viewFor(entry));
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.textContent).toBe(step.text);
  });

  test.each(["CC0", "CC BY", "CC BY-SA", "CC-BY-4.0", "CC-BY-SA-4.0"])(
    "shows the source, author and %s license beside the link",
    (license) => {
      renderStep(viewFor({ ...media, license }));
      const description = `${media.source} · By ${media.author} · ${license}`;
      const link = screen.getByRole("link", { name: linkName, description });
      expect(link.textContent).toBe("Video for this step on video.example.org (opens in a new tab)");
      expect(screen.getByText(description)).toBeDefined();
      expect(screen.getByText(step.text)).toBeDefined();
    },
  );

  test("accepts a YouTube video identifier without extra parameters", () => {
    const url = "https://www.youtube.com/watch?v=abcdefghijk";
    renderStep(viewFor({ ...media, url }));
    expect(screen.getByRole("link").getAttribute("href")).toBe(url);
  });

  test("rejects additional parameters on a YouTube link", () => {
    renderStep(viewFor({ ...media, url: "https://www.youtube.com/watch?v=abcdefghijk&si=tracking" }));
    expect(screen.queryByRole("link")).toBeNull();
  });

  test("opens a Cook without loading, playing or opening external media", async () => {
    const fetchMedia = vi.fn(() => Promise.resolve(json({})));
    vi.stubGlobal("fetch", fetchMedia);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

    const { container, requests } = renderCook(viewFor(media));
    const current = within(await screen.findByRole("region", { name: "Now" }));
    const link = current.getByRole("link", { name: linkName });

    expect(current.getByText(step.text)).toBeDefined();
    expect(link.getAttribute("href")).toBe(media.url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(link.hasAttribute("ping")).toBe(false);
    expect(container.querySelector("iframe, video, audio, embed, object, [autoplay]")).toBeNull();
    expect(container.querySelector('[src*="video.example.org"]')).toBeNull();
    expect(document.querySelector('link[href*="video.example.org"]')).toBeNull();
    expect(fetchMedia).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    expect(requests).toEqual(["GET /api/v1/me", "GET /api/v1/cooks/c1"]);
  });

  test.each(["keyboard", "pointer"])(
    "requires explicit %s activation and preserves Cook progress and the running timer",
    async (input) => {
      const { user, requests, router } = renderCook(viewFor(media));
      const current = within(await screen.findByRole("region", { name: "Now" }));
      const link = current.getByRole("link", { name: linkName });
      const next = current.getByRole("button", { name: "Next" });
      const timer = within(screen.getByRole("region", { name: "Timers" })).getByRole("listitem");

      expect(current.getByText(step.text)).toBeDefined();
      expect(current.queryByRole("button", { name: "Start timer" })).toBeNull();

      const navigations: string[] = [];
      function observeNavigation(event: MouseEvent) {
        if (event.target !== link) return;
        if (!event.defaultPrevented) navigations.push(link.getAttribute("href") ?? "");
        // Observe native anchor activation without asking jsdom to navigate.
        event.preventDefault();
      }

      document.addEventListener("click", observeNavigation);
      try {
        next.focus();
        await user.tab({ shift: true });
        expect(document.activeElement).toBe(link);
        expect(navigations).toEqual([]);

        if (input === "keyboard") {
          await user.keyboard("{Enter}");
        } else {
          await user.click(link);
        }

        expect(navigations).toEqual([media.url]);
        expect(router.state.location.pathname).toBe("/cooks/c1");
        expect(current.getByText(step.text)).toBeDefined();
        expect(current.getByRole("button", { name: "Next" })).toBe(next);
        expect(within(screen.getByRole("region", { name: "Timers" })).getByRole("listitem")).toBe(timer);
        expect(current.queryByRole("button", { name: "Start timer" })).toBeNull();
        expect(requests).toEqual(["GET /api/v1/me", "GET /api/v1/cooks/c1"]);

        await user.click(next);
        await waitFor(() => {
          expect(current.getByText("Pour into the pan.")).toBeDefined();
        });
        expect(current.queryByRole("link")).toBeNull();
        expect(requests).toContain("POST /api/v1/cooks/c1/events");
      } finally {
        document.removeEventListener("click", observeNavigation);
      }
    },
  );
});

test("keeps the link with the running step after focus advances", async () => {
  renderCook(viewFor(media), true);
  const running = within(await screen.findByRole("region", { name: "Running" }));
  const link = running.getByRole("link", { name: linkName });
  expect(linkName).toContain(link.textContent);
  expect(within(screen.getByRole("region", { name: "Now" })).queryByRole("link")).toBeNull();
});
