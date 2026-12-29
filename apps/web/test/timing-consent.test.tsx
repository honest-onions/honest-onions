// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, test } from "vitest";
import type { Schemas } from "../src/api/client.ts";
import { json, renderAt, type FakeApi } from "./render.tsx";

const get = "GET /api/v1/household/timing-consent";
const put = "PUT /api/v1/household/timing-consent";
const post = "POST /api/v1/cooks/c1/events";
const account = { id: "ada", name: "Ada", email: "ada@example.com" };
const householdId = "00000000-0000-4000-8000-000000000000";
const binding = "a".repeat(64);
const rev = (id: number) => `00000000-0000-4000-8000-00000000000${id}`;
const off: Schemas["TimingConsent"] = {
  accountId: account.id,
  householdId,
  binding,
  household: { enabled: false, revision: rev(1) },
  personal: null,
};
const allowed = {
  ...off,
  household: { enabled: true, revision: rev(2) },
  personal: { enabled: false, revision: rev(3) },
};
const optedIn = { ...allowed, personal: { enabled: true, revision: rev(4) } };
const cook = {
  id: "c1",
  title: "Soup",
  serveBy: "2026-12-29T18:00:00.000Z",
  timeline: { tasks: [{ node: "simmer", load: 0, range: { min: 0 } }], issues: [] },
  events: [],
  steps: [{ node: "simmer", text: "Simmer.", ingredients: [], recipe: null }],
};
const start = { type: "step-start", node: "simmer" };
const button = (name: string) => screen.findByRole<HTMLButtonElement>("button", { name });
async function click(name: string) {
  const target = await button(name);
  await waitFor(() => {
    expect(target.disabled).toBe(false);
  });
  fireEvent.click(target);
}
const permit = "Allow household timing";
const revoke = "Turn off household timing";
const join = "Opt in to step timing";
const leave = "Stop timing my steps";

function setup(path: string, extra: FakeApi = {}, role: "owner" | "cook" = "owner") {
  const settings: unknown[] = [];
  const events: unknown[] = [];
  const privateRequests: Request[] = [];
  let current: Schemas["TimingConsent"] = off;
  const home = {
    id: householdId,
    name: "Home",
    role,
    members: [{ ...account, userId: account.id, role }],
  };
  const view = renderAt(path, {
    "GET /api/v1/me": () => json(account),
    "GET /api/v1/household": () => json(home),
    "GET /api/v1/cooks/c1": () => json(cook),
    ...extra,
    [get]: (request) => {
      privateRequests.push(request);
      return extra[get]?.(request) ?? json(current);
    },
    [put]: async (request) => {
      privateRequests.push(request);
      const change = (await request.json()) as Schemas["ChangeTimingConsent"];
      settings.push(change);
      if (extra[put]) return extra[put](request);
      if (change.scope === "household") {
        current = change.enabled ? allowed : { ...off, household: { enabled: false, revision: rev(6) } };
      } else {
        current = change.enabled ? optedIn : { ...allowed, personal: { enabled: false, revision: rev(5) } };
      }
      return json({ revision: current[change.scope]?.revision });
    },
    [post]: async (request) => {
      privateRequests.push(request);
      events.push(await request.json());
      return extra[post]?.(request) ?? json({ id: String(events.length), at: "2026-12-29T18:00:00.000Z" }, 201);
    },
  });
  return { ...view, settings, events, privateRequests };
}

test("an owner permits timing and opts in separately, then can withdraw at either scope", async () => {
  const { settings, requests, privateRequests } = setup("/members");
  await button(permit);
  expect(screen.queryByRole("button", { name: join })).toBeNull();
  expect(screen.getByText(/future step/i)).toBeTruthy();
  expect(screen.getByText(/Cook history/i)).toBeTruthy();
  expect(screen.getByText(/everyone.*opt.in/i)).toBeTruthy();
  expect(settings).toEqual([]);
  await click(permit);
  await click(join);
  await click(leave);
  await button(join);
  await click(revoke);
  await button(permit);
  expect(screen.queryByRole("button", { name: join })).toBeNull();
  expect(settings).toEqual([
    { scope: "household", enabled: true, binding, expected: rev(1) },
    { scope: "personal", enabled: true, binding, expected: rev(3) },
    { scope: "personal", enabled: false, binding, expected: rev(4) },
    { scope: "household", enabled: false, binding, expected: rev(2) },
  ]);
  expect(requests.filter((key) => key === get)).toHaveLength(5);
  expect(document.body.textContent).not.toContain(binding);
  for (const request of privateRequests) {
    expect(request).toMatchObject({ mode: "same-origin", redirect: "error", cache: "no-store" });
  }
});

test("a cook can change only their own choice", async () => {
  let read = 0;
  const { settings } = setup("/members", { [get]: () => json(++read === 1 ? allowed : optedIn) }, "cook");
  await button(join);
  expect(screen.queryByRole("button", { name: revoke })).toBeNull();
  await click(join);
  await button(leave);
  expect(settings).toEqual([{ scope: "personal", enabled: true, binding, expected: rev(3) }]);
});

test.each([401, 403, 404, 409, 500])(
  "a %i while changing timing stops further edits and never replays",
  async (status) => {
    const { settings, requests } = setup("/members", { [put]: () => json({}, status) });
    await click(permit);
    expect((await screen.findByRole("alert")).textContent).toMatch(/sign in|owner|reload/i);
    expect(screen.queryByRole("button", { name: permit })).toBeNull();
    expect(settings).toHaveLength(1);
    expect(requests.filter((key) => key === get)).toHaveLength(1);
  },
);

test.each([{ accountId: "other" }, { householdId: "elsewhere" }, { binding: "b".repeat(64) }])(
  "a changed identity after a save cannot reveal another timing choice (%j)",
  async (change) => {
    let read = 0;
    const { settings } = setup("/members", { [get]: () => json(++read === 1 ? off : { ...optedIn, ...change }) });
    await click(permit);
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: leave })).toBeNull();
    expect(screen.queryByRole("button", { name: revoke })).toBeNull();
    expect(settings).toHaveLength(1);
  },
);

test("a late settings write after leaving and returning cannot load or replace another visit", async () => {
  const delayed = Promise.withResolvers<Response>();
  const { requests, router, privateRequests } = setup("/members", { [put]: () => delayed.promise });
  await click(permit);
  expect(await button(permit)).toHaveProperty("disabled", true);
  await act(async () => {
    await router.navigate("/library");
    await router.navigate("/members");
  });
  expect(await button(permit)).toHaveProperty("disabled", false);
  expect(privateRequests.find(({ method }) => method === "PUT")?.signal.aborted).toBe(true);
  await act(async () => {
    delayed.resolve(json({ revision: rev(2) }));
    await delayed.promise;
  });
  expect(requests.filter((key) => key === get)).toHaveLength(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

test.each([
  ["household off", off],
  ["personal off", allowed],
  ["opted in", optedIn],
] as const)("a Cook binds progress to the original personal choice (%s)", async (_label, choice) => {
  let current: Schemas["TimingConsent"] = choice;
  const { events, requests, privateRequests } = setup("/cooks/c1", { [get]: () => json(current) });
  await click("Next");
  await button("Done");
  current = { ...optedIn, personal: { enabled: true, revision: rev(9) } };
  await click("Done");
  await screen.findByText("All done.");
  const timing = { binding, expected: choice.personal?.enabled ? rev(4) : null };
  expect(events).toEqual([
    { ...start, timing },
    { ...start, type: "step-done", timing },
  ]);
  expect(requests.filter((key) => key === get)).toHaveLength(1);
  for (const request of privateRequests) {
    expect(request).toMatchObject({ mode: "same-origin", redirect: "error", cache: "no-store" });
  }
});

test("a Cook blocks a changed session without retrying anonymously or accepting a replacement binding", async () => {
  const { events, requests } = setup("/cooks/c1", {
    [get]: () => json(optedIn),
    [post]: () => json({}, 409),
  });
  await click("Next");
  await screen.findByText(/reload/i);
  expect(await button("Next")).toHaveProperty("disabled", true);
  fireEvent.click(await button("Next"));
  expect(events).toEqual([{ ...start, timing: { binding, expected: rev(4) } }]);
  expect(requests.filter((key) => key === get)).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
});

test("a Cook keeps the tab's binding without attribution when the settings read goes offline", async () => {
  let read = 0;
  const { router, events } = setup("/members", {
    [get]: () => (++read === 1 ? json(optedIn) : Promise.reject(new Error("offline"))),
  });
  await button(leave);
  await act(() => router.navigate("/cooks/c1"));
  await screen.findByText(/without.*timing/i);
  await click("Next");
  await button("Done");
  expect(events).toEqual([{ ...start, timing: { binding, expected: null } }]);
});

test.each([{ accountId: "other" }, { householdId: "elsewhere" }, { binding: "b".repeat(64) }])(
  "an open tab never adopts another Cook session (%j)",
  async (change) => {
    let read = 0;
    const { router, events } = setup("/members", {
      [get]: () => json(++read === 1 ? off : { ...optedIn, ...change }),
    });
    await button(permit);
    await act(() => router.navigate("/cooks/c1"));
    await screen.findByText(/reload/i);
    expect(await button("Next")).toHaveProperty("disabled", true);
    fireEvent.click(await button("Next"));
    expect(events).toEqual([]);
  },
);

test("a restored Cook discards pending consent and takes a fresh choice only for the same session", async () => {
  const delayed = Promise.withResolvers<Response>();
  let read = 0;
  const { events, privateRequests } = setup("/cooks/c1", { [get]: () => (++read === 1 ? delayed.promise : json(off)) });
  await waitFor(() => {
    expect(read).toBe(1);
  });
  expect(await button("Next")).toHaveProperty("disabled", true);
  fireEvent.click(await button("Next"));
  expect(events).toEqual([]);
  act(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await waitFor(async () => {
    expect(await button("Next")).toHaveProperty("disabled", false);
  });
  expect(privateRequests[0]?.signal.aborted).toBe(true);
  await act(async () => {
    delayed.resolve(json(optedIn));
    await delayed.promise;
  });
  await click("Next");
  await button("Done");
  expect(events).toEqual([{ ...start, timing: { binding, expected: null } }]);
});

function visibility(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

test("a hidden Members tab removes personal choices and checks the same account before restoring them", async () => {
  let current = optedIn;
  const { settings } = setup("/members", { [get]: () => json(current) });
  await button(leave);
  try {
    visibility(true);
    expect(screen.queryByRole("button", { name: leave })).toBeNull();
    current = { ...optedIn, accountId: "other" };
    visibility(false);
    await screen.findByText(/timing is unavailable/i);
    expect(screen.queryByRole("button", { name: leave })).toBeNull();
    expect(settings).toEqual([]);
  } finally {
    Reflect.deleteProperty(document, "hidden");
  }
});

test.each([
  ["GET /api/v1/me", 500],
  ["GET /api/v1/household", 404],
  [get, 401],
  [get, 403],
  [get, 404],
  [get, 409],
] as const)("a %s failure (%i) cannot fall back to anonymous writes", async (route, status) => {
  const { events } = setup("/cooks/c1", { [route]: () => json({}, status) });
  await screen.findByText(/reload/i);
  const next = await button("Next");
  expect(next.disabled).toBe(true);
  fireEvent.click(next);
  expect(events).toEqual([]);
});

test("a transient timing outage before the first binding visibly preserves only anonymous Cook progress", async () => {
  const { events, requests } = setup("/cooks/c1", { [get]: () => json({}, 503) });
  await screen.findByText(/without personal timing/i);
  await click("Next");
  await button("Done");
  expect(events).toEqual([start]);
  expect(requests.filter((key) => key === get)).toHaveLength(1);
});

test("a late event rejection cannot disable a fresh visit or replace its choice", async () => {
  const delayed = Promise.withResolvers<Response>();
  let current: Schemas["TimingConsent"] = optedIn;
  let count = 0;
  const { events, router, privateRequests } = setup("/cooks/c1", {
    [get]: () => json(current),
    [post]: () => (++count === 1 ? delayed.promise : json({ id: "fresh" }, 201)),
  });
  await click("Next");
  await waitFor(() => {
    expect(count).toBe(1);
  });
  current = off;
  await act(async () => {
    await router.navigate("/library");
    await router.navigate("/cooks/c1");
  });
  expect(privateRequests.find(({ method }) => method === "POST")?.signal.aborted).toBe(true);
  await act(async () => {
    delayed.resolve(json({}, 409));
    await delayed.promise;
  });
  await click("Next");
  await button("Done");
  expect(events).toEqual([
    { ...start, timing: { binding, expected: rev(4) } },
    { ...start, timing: { binding, expected: null } },
  ]);
});

const invite = "POST /api/v1/household/invites";
const createInvite = "Create invite link";

test("an invite that arrives before the first account check stays private if membership is denied", async () => {
  const read = Promise.withResolvers<Response>();
  const link = Promise.withResolvers<Response>();
  const { requests } = setup("/members", { [get]: () => read.promise, [invite]: () => link.promise });
  await screen.findByText(/checking timing/i);
  await click(createInvite);
  await act(async () => {
    link.resolve(json({ token: "early-invite" }, 201));
    await link.promise;
  });
  expect(screen.queryByLabelText("Invite link")).toBeNull();
  expect(await button(createInvite)).toHaveProperty("disabled", true);
  await act(async () => {
    read.resolve(interrupted(404));
    await read.promise;
  });
  await screen.findByText(/timing is unavailable/i);
  expect(screen.queryByLabelText("Invite link")).toBeNull();
  expect(screen.queryByRole("button", { name: createInvite })).toBeNull();
  expect(requests.filter((key) => key === invite)).toHaveLength(1);
});

test.each([401, 403, 404, 409])("a timing denial (%i) clears the owner's existing invite", async (status) => {
  const { requests } = setup("/members", {
    [invite]: () => json({ token: "old-invite" }, 201),
    [put]: () => interrupted(status),
  });
  await click(createInvite);
  await screen.findByLabelText("Invite link");
  await click(permit);
  await screen.findByRole("alert");
  expect(screen.queryByLabelText("Invite link")).toBeNull();
  expect(screen.queryByRole("button", { name: createInvite })).toBeNull();
  expect(requests.filter((key) => key === invite)).toHaveLength(1);
});

test("an account change during verification aborts a pending invite and ignores a late success", async () => {
  const late = Promise.withResolvers<Response>();
  let reads = 0;
  let signal: AbortSignal | undefined;
  const { requests } = setup("/members", {
    [get]: () => json(++reads === 1 ? off : { ...allowed, accountId: "other" }),
    [invite]: (request) => {
      signal = request.signal;
      return late.promise;
    },
  });
  await button(permit);
  await click(createInvite);
  await click(permit);
  await screen.findByRole("alert");
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    late.resolve(json({ token: "late-invite" }, 201));
    await late.promise;
  });
  expect(screen.queryByLabelText("Invite link")).toBeNull();
  expect(screen.queryByRole("button", { name: createInvite })).toBeNull();
  expect(requests.filter((key) => key === invite)).toHaveLength(1);
});

test("hiding Members drops the owner's link and cancels a pending replacement before rechecking access", async () => {
  const late = Promise.withResolvers<Response>();
  let reads = 0;
  const invitations: Request[] = [];
  const { settings } = setup("/members", {
    [get]: () => json(++reads === 1 ? off : { ...off, binding: "b".repeat(64) }),
    [invite]: (request) => {
      invitations.push(request);
      return invitations.length === 1 ? json({ token: "first-invite" }, 201) : late.promise;
    },
  });
  await button(permit);
  await click(createInvite);
  await screen.findByLabelText("Invite link");
  await click(createInvite);
  try {
    visibility(true);
    expect(screen.queryByLabelText("Invite link")).toBeNull();
    expect(invitations[1]?.signal.aborted).toBe(true);
    visibility(false);
    await screen.findByText(/timing is unavailable/i);
    await act(async () => {
      late.resolve(json({ token: "late-invite" }, 201));
      await late.promise;
    });
    expect(screen.queryByLabelText("Invite link")).toBeNull();
    expect(screen.queryByRole("button", { name: createInvite })).toBeNull();
    expect(invitations).toHaveLength(2);
    expect(settings).toEqual([]);
  } finally {
    Reflect.deleteProperty(document, "hidden");
  }
});

test("a late invite cannot replace one the owner requested after returning to Members", async () => {
  const first = Promise.withResolvers<Response>();
  let attempts = 0;
  const { router } = setup("/members", {
    [invite]: () => (++attempts === 1 ? first.promise : json({ token: "fresh" }, 201)),
  });
  await button(permit);
  await click(createInvite);
  await act(() => router.navigate("/members?again"));
  await button(permit);
  expect(attempts).toBe(1);
  await click(createInvite);
  await screen.findByLabelText("Invite link");
  await act(async () => {
    first.resolve(json({ token: "stale" }, 201));
    await first.promise;
  });
  expect(screen.getByLabelText<HTMLInputElement>("Invite link").value).toBe(
    `${globalThis.location.origin}/invite#fresh`,
  );
  expect(attempts).toBe(2);
});

/** Headers arrived, but the connection closed while reading the problem. */
function interrupted(status: number) {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new TypeError("connection lost"));
    },
  });
  return new Response(body, { status });
}

test.each([401, 403, 404, 409])("a truncated timing denial (%i) never permits Cook progress", async (status) => {
  const { events, requests } = setup("/cooks/c1", { [get]: () => interrupted(status) });
  const next = await button("Next");
  await waitFor(() => {
    expect(screen.queryByText(/checking timing/i)).toBeNull();
  });
  fireEvent.click(next);
  expect(requests).not.toContain(post);
  expect(events).toEqual([]);
  expect(next.disabled).toBe(true);
  expect(screen.getByText(/reload/i)).toBeTruthy();
});

test.each([401, 403, 404])("an invite denial (%i) cancels the outstanding personal timing read", async (status) => {
  const read = Promise.withResolvers<Response>();
  const { privateRequests, settings } = setup("/members", {
    [get]: () => read.promise,
    [invite]: () => json({}, status),
  });
  await screen.findByText(/checking timing/i);
  await click(createInvite);
  await screen.findByText(/couldn't make/i);
  await act(async () => {
    read.resolve(json(optedIn));
    await read.promise;
  });
  expect(screen.queryByRole("heading", { name: "Private step timing" })).toBeNull();
  expect(privateRequests[0]?.signal.aborted).toBe(true);
  expect(settings).toEqual([]);
});

test("an interrupted invite denial closes visible settings and cancels an outstanding opt-out", async () => {
  const save = Promise.withResolvers<Response>();
  const { privateRequests, requests } = setup("/members", {
    [get]: () => json(optedIn),
    [put]: () => save.promise,
    [invite]: () => interrupted(403),
  });
  await click(leave);
  await click(createInvite);
  await screen.findByText(/couldn't make/i);
  expect(screen.queryByRole("button", { name: leave })).toBeNull();
  expect(screen.queryByRole("button", { name: createInvite })).toBeNull();
  expect(privateRequests.find(({ method }) => method === "PUT")?.signal.aborted).toBe(true);
  await act(async () => {
    save.resolve(json({ revision: rev(5) }));
    await save.promise;
  });
  expect(requests.filter((route) => route === get)).toHaveLength(1);
});

test("an account rejection during sign-out removes personal timing from Members", async () => {
  setup("/members", { [get]: () => json(optedIn), "POST /api/auth/sign-out": () => interrupted(401) });
  await button(leave);
  await click("Sign out");
  await screen.findByText(/couldn't sign out/i);
  expect(screen.queryByRole("button", { name: leave })).toBeNull();
});

test("an invitation outage keeps the same choice while a previous visit's late denial has no effect", async () => {
  const first = Promise.withResolvers<Response>();
  let attempts = 0;
  const { router } = setup("/members", {
    [get]: () => json(optedIn),
    [invite]: () => (++attempts === 1 ? first.promise : interrupted(503)),
  });
  await button(leave);
  await click(createInvite);
  await act(() => router.navigate("/members?again"));
  await button(leave);
  await act(async () => {
    first.resolve(json({}, 401));
    await first.promise;
  });
  await click(createInvite);
  await screen.findByText(/couldn't make/i);
  expect(screen.getByRole("button", { name: leave })).toHaveProperty("disabled", false);
});

test("an interrupted 503 still allows ordinary progress after checking household membership", async () => {
  const { events } = setup("/cooks/c1", { [get]: () => interrupted(503) });
  await screen.findByText(/without personal timing/i);
  await click("Next");
  await button("Done");
  expect(events).toEqual([start]);
});

const signOut = "POST /api/auth/sign-out";

/** Report when headers arrive, but leave the body open until cleanup. */
function stalled(status: number) {
  const headers = Promise.withResolvers<undefined>();
  let close: () => void;
  const body = new ReadableStream({
    start(controller) {
      close = () => {
        controller.close();
      };
    },
  });
  return {
    sent: headers.promise,
    reply() {
      headers.resolve(undefined);
      return new Response(body, { status });
    },
    finish() {
      close();
    },
  };
}

test.each([
  ["write", 401],
  ["write", 409],
  ["verification", 403],
  ["verification", 404],
] as const)("a %s rejection (%i) removes my previous timing choice before its body arrives", async (stage, status) => {
  const problem = stalled(status);
  let reads = 0;
  const { settings } = setup("/members", {
    [get]: () => (++reads === 1 ? json(optedIn) : problem.reply()),
    [put]: () => (stage === "write" ? problem.reply() : json({ revision: rev(5) })),
  });
  try {
    await click(leave);
    await act(() => problem.sent);
    expect(screen.queryByRole("heading", { name: "Private step timing" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/sign in|owner|reload/i);
    expect(settings).toHaveLength(1);
    expect(reads).toBe(stage === "write" ? 1 : 2);
  } finally {
    problem.finish();
  }
});

test("a successful sign-out clears personal choices despite interrupted JSON", async () => {
  const { router } = setup("/members", { [get]: () => json(optedIn), [signOut]: () => interrupted(200) });
  await button(leave);
  await click("Sign out");
  await waitFor(() => {
    expect(router.state.location.pathname).toBe("/sign-in");
  });
  expect(screen.queryByRole("button", { name: leave })).toBeNull();
});

test.each([401, 403, 404, 409])(
  "a sign-out denial (%i) follows the shell from Library through Members and Cook",
  async (status) => {
    const late = Promise.withResolvers<Response>();
    const { router, events, requests } = setup("/library", {
      "GET /api/v1/library": () => json({ recipes: [] }),
      [signOut]: () => late.promise,
      [get]: () => json(optedIn),
    });
    await click("Sign out");
    await act(() => router.navigate("/members"));
    await button(leave);
    await act(async () => {
      late.resolve(interrupted(status));
      await late.promise;
    });
    await screen.findByText(/couldn't sign out/i);
    expect(screen.queryByRole("button", { name: leave })).toBeNull();
    await act(() => router.navigate("/cooks/c1"));
    const next = await button("Next");
    expect(next.disabled).toBe(true);
    fireEvent.click(next);
    expect(events).toEqual([]);
    expect(requests.filter((key) => key === get)).toHaveLength(1);
  },
);

test("a sign-out denial arriving in Cook blocks current actions and closes its open batch editor", async () => {
  const late = Promise.withResolvers<Response>();
  const problem = stalled(401);
  const { router, events } = setup("/library", {
    "GET /api/v1/library": () => json({ recipes: [] }),
    "GET /api/v1/cooks/c1/batches": () => json({ operations: [] }),
    [signOut]: () => late.promise,
    [get]: () => json(optedIn),
  });
  await click("Sign out");
  await act(() => router.navigate("/cooks/c1"));
  await click("Plan batches for Soup");
  await button("Close batches");
  try {
    await act(async () => {
      late.resolve(problem.reply());
      await late.promise;
    });
    const next = await button("Next");
    fireEvent.click(next);
    expect(next.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Close batches" })).toBeNull();
    expect(events).toEqual([]);
  } finally {
    problem.finish();
  }
});

test("a late successful sign-out from a previous shell cannot navigate a new session away", async () => {
  const late = Promise.withResolvers<Response>();
  const { router } = setup("/members", { [get]: () => json(optedIn), [signOut]: () => late.promise });
  await button(leave);
  await click("Sign out");
  await act(() => router.navigate("/sign-in"));
  await screen.findByRole("heading", { name: "Sign in" });
  await act(() => router.navigate("/members"));
  await button(leave);
  await act(async () => {
    late.resolve(json({ success: true }));
    await late.promise;
  });
  expect(router.state.location.pathname).toBe("/members");
  expect(screen.getByRole("button", { name: leave })).toHaveProperty("disabled", false);
});

test("a transient sign-out failure leaves a verified choice available without another read", async () => {
  const { requests } = setup("/members", { [get]: () => json(optedIn), [signOut]: () => interrupted(503) });
  await button(leave);
  await click("Sign out");
  await screen.findByText(/couldn't sign out/i);
  expect(screen.getByRole("button", { name: leave })).toHaveProperty("disabled", false);
  expect(requests.filter((key) => key === get)).toHaveLength(1);
});
