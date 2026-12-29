import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { buildLibrary, expand } from "@honestonions/engines/core";
import { type Progress, replan, schedule } from "@honestonions/engines/schedule";
import { localReferenceId, FORMAT, Version, versionId } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { moveRef, putVersion } from "../src/objects.ts";
import { CookReplanSchema, CreatedCookSchema } from "../src/routes/cooks.ts";

const ORIGIN = "http://localhost";
const SERVE_BY = "2026-12-25T18:00:00.000Z";
const at = (seconds: number, ms = 0) => new Date(Date.parse(SERVE_BY) + seconds * 1000 + ms).toISOString();

const tea = Version.parse({
  format: FORMAT,
  implementation: {
    id: "tea",
    name: "Tea",
    produces: [{ port: "out", product: localReferenceId("p", "tea") }],
    params: {},
    nodes: [
      {
        id: "steep",
        kind: "op",
        technique: localReferenceId("t", "steep"),
        text: "Steep the tea.",
        time: { attention: "passive", duration: "2 min" },
      },
    ],
    outputs: { out: { from: "steep" } },
  },
  parents: [],
  lock: {},
});
const library = buildLibrary([{ format: FORMAT, implementations: [tea.implementation] }]);
const expansion = expand(library, "tea");
const planned = schedule(expansion, library);

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

/** Record events on a single step and compare each API replan with the scheduler. */
async function setup() {
  const { db } = await server.freshDatabase();
  const auth = createAuth({ db, secret: "test-secret-that-is-at-least-32-characters", baseURL: ORIGIN });
  const app = createApp({ logger: { error: () => undefined }, auth, db });
  const householdId = await createHousehold(db, "mine");
  const expiresAt = new Date(Date.now() + 3_600_000);
  const invite = await createInvite(db, { expiresAt, householdId, role: "owner" });
  const signUp = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ name: "mine", email: "mine@example.com", password: "correct horse battery", invite }),
  });
  expect(signUp.status).toBe(200);
  const session = signUp.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
  const headers = { Cookie: session, Origin: ORIGIN, "Content-Type": "application/json" };
  const id = versionId(tea);
  expect(await putVersion(db, householdId, id, tea)).toEqual({ ok: true, id });
  expect(await moveRef(db, householdId, { name: "tea", expected: null, target: id })).toMatchObject({ ok: true });
  const post = async (path: string, body: unknown) => {
    const res = await app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
    expect(res.status).toBe(201);
    return res.json();
  };
  const cook = CreatedCookSchema.parse(await post("/api/v1/cooks", { ref: "tea", serveBy: SERVE_BY }));
  const path = `/api/v1/cooks/${cook.id}`;
  const event = (type: string, when: string) => post(`${path}/events`, { type, node: "steep", at: when });
  const check = async (when: string, progress: Progress) => {
    const res = await app.request(`${path}/replan?at=${encodeURIComponent(when)}`, { headers });
    expect(res.status).toBe(200);
    const out = CookReplanSchema.parse(await res.json());
    const expected = replan(expansion, library, planned, progress);
    expect(out.tasks).toEqual(expected.tasks);
    expect(out.issues).toEqual(expected.issues);
  };
  return { event, check };
}

const end = -90;
const plannedLength = [{ node: "steep", start: end - 120, end }];

test.each(["step-start", "timer-start"])(
  "uses the planned length when the only %s is after completion",
  async (type) => {
    const { event, check } = await setup();
    await event("step-done", at(end));
    await event(type, at(-60));
    await check(at(end, -1), { now: end, done: [], running: [] });
    await check(at(end), { now: end, done: plannedLength, running: [] });
    await check(at(-60), { now: -60, done: plannedLength, running: [] });
  },
);

test.each(["step-start", "timer-start"])("ignores a %s recorded first but one millisecond too late", async (type) => {
  const { event, check } = await setup();
  await event(type, at(end, 1));
  await event("step-done", at(end));
  await check(at(-60), { now: -60, done: plannedLength, running: [] });
});

test("keeps the earliest valid start despite a late duplicate and a second completion", async () => {
  const { event, check } = await setup();
  await event("step-start", at(-180));
  await event("timer-start", at(-150));
  await event("step-done", at(end));
  await event("step-start", at(-75));
  await event("step-done", at(-60));
  const done = [{ node: "steep", start: -180, end }];
  await check(at(-60), { now: -60, done, running: [] });
});

test("accepts a start at the exact completion time even if recorded afterwards", async () => {
  const { event, check } = await setup();
  await event("step-done", at(end));
  await event("timer-start", at(end));
  const done = [{ node: "steep", start: end, end }];
  await check(at(end), { now: end, done, running: [] });
});
