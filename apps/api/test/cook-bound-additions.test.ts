import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { buildLibrary, wrapLibrary } from "@honestonions/engines/core";
import { localReferenceId, Bundle, FORMAT } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { moveRef, putVersion } from "../src/objects.ts";
import { CookSchema, CreatedCookSchema } from "../src/routes/cooks.ts";

const ORIGIN = "http://localhost";
const soup = Bundle.parse({
  format: FORMAT,
  products: [
    { id: localReferenceId("p", "herb"), slug: "herb", name: "herb" },
    { id: localReferenceId("p", "basil"), slug: "basil", name: "fresh basil", is_a: [localReferenceId("p", "herb")] },
    { id: localReferenceId("p", "soup"), slug: "soup", name: "soup" },
  ],
  implementations: [
    {
      id: "make-soup",
      produces: [{ port: "out", product: localReferenceId("p", "soup") }],
      params: { volume: { kind: "scale", default: "1 [cup_us]" } },
      nodes: [
        { id: "seasoning", kind: "input", product: localReferenceId("p", "herb"), open: true },
        {
          id: "simmer",
          kind: "op",
          technique: localReferenceId("t", "simmer"),
          text: "Add {seasoning}.",
          time: { attention: "passive", duration: "5 min" },
          in: [{ from: "seasoning", interject: { at: "2 min" } }],
        },
      ],
      outputs: { out: { from: "simmer" } },
    },
    {
      id: "basil-soup",
      produces: [{ port: "out", product: localReferenceId("p", "soup") }],
      params: { volume: { kind: "scale", default: "1 [cup_us]" } },
      nodes: [
        {
          id: "pot",
          kind: "use",
          product: localReferenceId("p", "soup"),
          qty: "1 [cup_us]",
          measured: "after",
          select: { implementation: "make-soup" },
          bind: { seasoning: { product: localReferenceId("p", "basil"), qty: "3 g" } },
        },
      ],
      outputs: { out: { from: "pot" } },
    },
  ],
});

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

async function startSoup() {
  const { db } = await server.freshDatabase();
  const auth = createAuth({ db, secret: "test-secret-that-is-at-least-32-characters", baseURL: ORIGIN });
  const app = createApp({ logger: { error: () => undefined }, auth, db });
  const household = await createHousehold(db, "mine");
  const expiresAt = new Date(Date.now() + 3_600_000);
  const invite = await createInvite(db, { expiresAt, householdId: household, role: "owner" });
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

  const lib = buildLibrary([soup]);
  const wrapped = wrapLibrary(lib);
  expect(lib.issues).toEqual([]);
  expect(wrapped.issues).toEqual([]);
  await withNamespace(db, household, async (tx) => {
    for (const product of lib.products.values())
      await tx.insert(schema.products).values({ namespaceId: household, id: product.id, body: product });
  });
  for (const [name, { id, version }] of wrapped.versions) {
    expect(await putVersion(db, household, id, version)).toEqual({ ok: true, id });
    expect(await moveRef(db, household, { name, expected: null, target: id })).toMatchObject({ ok: true });
  }

  const headers = { Cookie: session, Origin: ORIGIN, "Content-Type": "application/json" };
  const started = await app.request("/api/v1/cooks", {
    method: "POST",
    headers,
    body: JSON.stringify({ ref: "basil-soup", serveBy: "2026-12-25T18:00:00.000Z", params: { volume: "2 [cup_us]" } }),
  });
  expect(started.status).toBe(201);
  const { id } = CreatedCookSchema.parse(await started.json());
  const res = await app.request(`/api/v1/cooks/${id}`, { headers });
  expect(res.status).toBe(200);
  return CookSchema.parse(await res.json());
}

test("a bound timed addition agrees with the Cook step and ingredients at the chosen scale", async () => {
  const cook = await startSoup();
  expect(cook.timeline.issues).toEqual([]);
  expect(cook.timeline.tasks).toMatchObject([{ node: "pot/simmer", additions: [{ from: "pot/seasoning" }] }]);
  expect(cook.steps).toMatchObject([
    {
      node: "pot/simmer",
      text: "Add 6 g fresh basil.",
      ingredients: [{ name: "fresh basil", amount: "6 g" }],
      additions: [{ from: "pot/seasoning", name: "fresh basil", amount: "6 g" }],
    },
  ]);
});
