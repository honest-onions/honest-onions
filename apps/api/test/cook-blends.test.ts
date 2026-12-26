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
const egg = Product.parse({ id: "egg", name: "egg", round_to: "1 {egg}" });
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
    params: { volume: { kind: "scale", default: "1 [cup_us]" } },
    nodes: [
      { id: "sugar", kind: "input", product: "sugar", qty: "1 [tbs_us]" },
      {
        id: "base",
        kind: "choice",
        default: "ready",
        options: {
          ready: { product: "pancake-mix", qty: "1/2 [cup_us]" },
          blend: {
            inputs: [
              { product: "oat-flour", qty: "10 g" },
              { product: egg.id, qty: "1 {egg}" },
              { product: "water", qty: "1 [tbs_us]", utility: true },
              { product: salt.id, qty: "2 {pinch}" },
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
        in: ["sugar", "base", "milk"],
        time: { attention: "active", duration: "1 min" },
      },
    ],
    outputs: { out: { from: "mix", conversions: [{ qty: "1 [cup_us]", equals: "240 g" }] } },
  },
  parents: [],
  lock: {},
});

const portion = Version.parse({
  format: FORMAT,
  implementation: {
    id: "portion",
    produces: [{ port: "out", product: "batter" }],
    params: {},
    nodes: [
      {
        id: "batch",
        kind: "use",
        product: "batter",
        qty: "120 g",
        measured: "after",
        select: { implementation: "batter" },
        choose: { base: "blend" },
      },
    ],
    outputs: { out: { from: "batch" } },
  },
  parents: [],
  lock: { batch: versionId(batter) },
});

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

async function setup(...others: Version[]) {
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
  await withNamespace(db, household, async (tx) => {
    for (const product of [egg, salt])
      await tx.insert(schema.products).values({ namespaceId: household, id: product.id, body: product });
  });
  for (const version of [batter, ...others]) {
    const id = versionId(version);
    const name = version.implementation.id;
    expect(await putVersion(db, household, id, version)).toEqual({ ok: true, id });
    expect(await moveRef(db, household, { name, expected: null, target: id })).toMatchObject({ ok: true });
  }

  const headers = { Cookie: session, Origin: ORIGIN, "Content-Type": "application/json" };
  return async (ref: string, base?: string, volume?: string) => {
    const started = await app.request("/api/v1/cooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ ref, serveBy: "2026-12-25T18:00:00.000Z", choose: { base }, params: { volume } }),
    });
    expect(started.status).toBe(201);
    const cook = CreatedCookSchema.parse(await started.json());
    const res = await app.request(`/api/v1/cooks/${cook.id}`, { headers });
    expect(res.status).toBe(200);
    const result = CookSchema.parse(await res.json());
    expect(result.timeline.issues).toEqual([]);
    return result.steps;
  };
}

test("a Cook lists the blend in stored order between the input and the purchase", async () => {
  const cook = await setup();
  const steps = await cook("batter", "blend");
  expect(steps.find((step) => step.node === "mix")?.ingredients).toEqual([
    { name: "sugar", amount: "1 tbsp" },
    { name: "egg", amount: "1 egg" },
    { name: "oat flour", amount: "10 g" },
    { name: "table salt", amount: "2 pinches" },
    { name: "milk", amount: "¼ cup" },
  ]);
});

test("doubling the Cook scales the blend and switching back lists only the ready mix", async () => {
  const cook = await setup();
  const blend = await cook("batter", "blend", "2 [cup_us]");
  expect(blend.find((step) => step.node === "mix")?.ingredients).toEqual([
    { name: "sugar", amount: "2 tbsp" },
    { name: "egg", amount: "2 eggs" },
    { name: "oat flour", amount: "20 g" },
    { name: "table salt", amount: "about ¼ tsp" },
    { name: "milk", amount: "½ cup" },
  ]);
  const ready = await cook("batter", "ready", "2 [cup_us]");
  expect(ready.find((step) => step.node === "mix")?.ingredients).toEqual([
    { name: "sugar", amount: "2 tbsp" },
    { name: "pancake mix", amount: "1 cup" },
    { name: "milk", amount: "½ cup" },
  ]);
});

test("a measured draw does not list the entire blend", async () => {
  const measured = Version.parse({
    ...batter,
    implementation: {
      ...batter.implementation,
      id: "measured",
      nodes: batter.implementation.nodes.map((node) =>
        node.kind === "op" ? { ...node, in: ["sugar", { from: "base", qty: "1 [tbs_us]" }, "milk"] } : node,
      ),
    },
  });
  const cook = await setup(measured);
  const steps = await cook("measured", "blend");
  expect(steps.find((step) => step.node === "mix")?.ingredients).toEqual([
    { name: "sugar", amount: "1 tbsp" },
    { name: "milk", amount: "¼ cup" },
  ]);
});

test("a half batch rounds the blend's egg to a whole count", async () => {
  const cook = await setup();
  const steps = await cook("batter", "blend", "1/2 [cup_us]");
  expect(steps.find((step) => step.node === "mix")?.ingredients).toContainEqual({ name: "egg", amount: "1 egg" });
});

test("a parent's converted demand makes the selected blend's scaled flour approximate", async () => {
  const cook = await setup(portion);
  const steps = await cook("portion");
  expect(steps.find((step) => step.node === "batch/mix")?.ingredients).toContainEqual({
    name: "oat flour",
    amount: "about 5 g",
  });
});
