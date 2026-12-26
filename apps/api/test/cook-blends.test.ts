import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { FORMAT, Product, Version, versionId } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { moveRef, putVersion } from "../src/objects.ts";
import { CookSchema, CreatedCookSchema } from "../src/routes/cooks.ts";

const ORIGIN = "http://localhost";
const salt = Product.parse({
  id: "salt-table",
  name: "table salt",
  conversions: [{ qty: "1 {pinch}", equals: "1/16 [tsp_us]" }],
});

const batter = Version.parse({
  format: FORMAT,
  implementation: {
    id: "batter",
    produces: [{ port: "out", product: "batter" }],
    params: { batches: { kind: "scale", default: "1 {batch}" } },
    nodes: [
      { id: "sugar", kind: "input", product: "sugar", qty: "1 [tbs_us]" },
      {
        id: "flour",
        kind: "choice",
        default: "ready",
        options: {
          ready: { product: "self-rising-flour", qty: "1/2 [cup_us]" },
          blend: {
            inputs: [
              { product: "all-purpose-flour", qty: "1/2 [cup_us]" },
              { product: "baking-powder", qty: "3/4 [tsp_us]" },
              { product: salt.id, qty: "2 {pinch}" },
              { product: "water", qty: "1 [cup_us]", utility: true },
            ],
          },
        },
      },
      { id: "milk", kind: "use", product: "milk", qty: "1/4 [cup_us]", measured: "after", select: { buy: {} } },
      {
        id: "mix",
        kind: "op",
        technique: "mix",
        text: "Mix the batter.",
        in: ["sugar", "flour", "milk"],
        time: { attention: "active", duration: "1 min" },
      },
    ],
    outputs: { out: { from: "mix" } },
  },
  parents: [],
  lock: {},
});

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

async function setup() {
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
  await withNamespace(db, household, (tx) =>
    tx.insert(schema.products).values({ namespaceId: household, id: salt.id, body: salt }),
  );
  const id = versionId(batter);
  expect(await putVersion(db, household, id, batter)).toEqual({ ok: true, id });
  expect(await moveRef(db, household, { name: "batter", expected: null, target: id })).toMatchObject({ ok: true });

  const headers = { Cookie: session, Origin: ORIGIN, "Content-Type": "application/json" };
  return async (flour: string, batches?: string) => {
    const started = await app.request("/api/v1/cooks", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ref: "batter",
        serveBy: "2026-12-25T18:00:00.000Z",
        choose: { flour },
        params: { batches },
      }),
    });
    expect(started.status).toBe(201);
    const cook = CreatedCookSchema.parse(await started.json());
    const res = await app.request(`/api/v1/cooks/${cook.id}`, { headers });
    expect(res.status).toBe(200);
    const result = CookSchema.parse(await res.json());
    expect(result.timeline.issues).toEqual([]);
    return result.steps.find((step) => step.node === "mix")?.ingredients;
  };
}

test("a Cook lists the selected blend's pantry ingredients between the input and the purchase", async () => {
  const ingredients = await setup();
  expect(await ingredients("blend")).toEqual([
    { name: "sugar", amount: "1 tbsp" },
    { name: "all purpose flour", amount: "½ cup" },
    { name: "baking powder", amount: "¾ tsp" },
    { name: "table salt", amount: "2 pinches" },
    { name: "milk", amount: "¼ cup" },
  ]);
});

test("doubling a Cook scales each blend ingredient and switching back lists only the chosen flour", async () => {
  const ingredients = await setup();
  expect(await ingredients("blend", "2 {batch}")).toEqual([
    { name: "sugar", amount: "2 tbsp" },
    { name: "all purpose flour", amount: "1 cup" },
    { name: "baking powder", amount: "1½ tsp" },
    { name: "table salt", amount: "about ¼ tsp" },
    { name: "milk", amount: "½ cup" },
  ]);
  expect(await ingredients("ready", "2 {batch}")).toEqual([
    { name: "sugar", amount: "2 tbsp" },
    { name: "self rising flour", amount: "1 cup" },
    { name: "milk", amount: "½ cup" },
  ]);
});
