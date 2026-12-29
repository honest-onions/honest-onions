import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { localReferenceId, FORMAT, type InItem, Product, Version, versionId } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { moveRef, putVersion } from "../src/objects.ts";
import { CookSchema, CreatedCookSchema } from "../src/routes/cooks.ts";

const ORIGIN = "http://localhost";
const egg = Product.parse({ id: localReferenceId("p", "egg"), slug: "egg", name: "egg", round_to: "1 {egg}" });
const salt = Product.parse({
  id: localReferenceId("p", "salt-table"),
  slug: "salt-table",
  name: "table salt",
  conversions: [{ qty: "1 {pinch}", equals: "1/16 [tsp_us]" }],
});

const batter = Version.parse({
  format: FORMAT,
  implementation: {
    id: "batter",
    produces: [{ port: "out", product: localReferenceId("p", "batter") }],
    params: { volume: { kind: "scale", default: "1 [cup_us]" } },
    nodes: [
      { id: "sugar", kind: "input", product: localReferenceId("p", "sugar"), qty: "1 [tbs_us]" },
      {
        id: "base",
        kind: "choice",
        default: "ready",
        options: {
          ready: { product: localReferenceId("p", "pancake-mix"), qty: "1/2 [cup_us]" },
          blend: {
            inputs: [
              { product: localReferenceId("p", "oat-flour"), qty: "10 g" },
              { product: egg.id, qty: "1 {egg}" },
              { product: localReferenceId("p", "water"), qty: "1 [tbs_us]", utility: true },
              { product: localReferenceId("p", "sugar"), qty: "5 g" },
              { product: salt.id, qty: "2 {pinch}" },
            ],
          },
        },
      },
      {
        id: "milk",
        kind: "use",
        product: localReferenceId("p", "milk"),
        qty: "1/4 [cup_us]",
        measured: "after",
        select: { buy: {} },
      },
      {
        id: "mix",
        kind: "op",
        technique: localReferenceId("t", "mix"),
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
    produces: [{ port: "out", product: localReferenceId("p", "batter") }],
    params: {},
    nodes: [
      {
        id: "batch",
        kind: "use",
        product: localReferenceId("p", "batter"),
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

async function setup({ products = [egg, salt], versions = [batter] } = {}) {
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
    const pantry = ["sugar", "milk", "oat-flour", "pancake-mix", "water", "batter"].map((slug) => ({
      id: localReferenceId("p", slug),
      slug,
      name: slug.replace(/-/g, " "),
    }));
    for (const product of [...products, ...pantry])
      await tx.insert(schema.products).values({ namespaceId: household, id: product.id, body: product });
  });
  for (const version of versions) {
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

// The blend is a set. Canonical JSON sorts these Product IDs as oat flour, sugar, egg, then table salt.
test("a Cook lists the blend's pantry amounts between the ordinary input and purchase, including both sugars", async () => {
  const cook = await setup();
  const steps = await cook("batter", "blend");
  expect(steps.find((step) => step.node === "mix")?.ingredients).toEqual([
    { name: "sugar", amount: "1 tbsp" },
    { name: "oat flour", amount: "10 g" },
    { name: "sugar", amount: "5 g" },
    { name: "egg", amount: "1 egg" },
    { name: "table salt", amount: "2 pinches" },
    { name: "milk", amount: "¼ cup" },
  ]);
});

test("doubling a Cook scales each component and switching back lists only the ready mix for that choice", async () => {
  const cook = await setup();
  const blend = await cook("batter", "blend", "2 [cup_us]");
  expect(blend.find((step) => step.node === "mix")?.ingredients).toEqual([
    { name: "sugar", amount: "2 tbsp" },
    { name: "oat flour", amount: "20 g" },
    { name: "sugar", amount: "10 g" },
    { name: "egg", amount: "2 eggs" },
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

function batterWithDraw(draw: InItem) {
  return Version.parse({
    ...batter,
    implementation: {
      ...batter.implementation,
      nodes: batter.implementation.nodes.map((node) =>
        node.kind === "op" ? { ...node, in: ["sugar", draw, "milk"] } : node,
      ),
    },
  });
}

test("an as-needed blend shows the scaled amounts as limits for its pantry ingredients", async () => {
  const cook = await setup({ versions: [batterWithDraw({ from: "base", as_needed: true })] });
  const steps = await cook("batter", "blend", "2 [cup_us]");
  expect(steps.find((step) => step.node === "mix")?.ingredients).toEqual([
    { name: "sugar", amount: "2 tbsp" },
    { name: "oat flour", amount: "up to 20 g" },
    { name: "sugar", amount: "up to 10 g" },
    { name: "egg", amount: "up to 2 eggs" },
    { name: "table salt", amount: "up to about ¼ tsp" },
    { name: "milk", amount: "½ cup" },
  ]);
});

test.each(["1 [tbs_us]", "remainder"])("a draw of %s does not list the whole blend", async (qty) => {
  const cook = await setup({ versions: [batterWithDraw({ from: "base", qty })] });
  const steps = await cook("batter", "blend");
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
  const cook = await setup({ versions: [batter, portion] });
  const steps = await cook("portion");
  expect(steps.find((step) => step.node === "batch/mix")?.ingredients).toContainEqual({
    name: "oat flour",
    amount: "about 5 g",
  });
});

test("a zero rounding multiple allows Cook creation and keeps the scaled egg amount", async () => {
  const cook = await setup({ products: [{ ...egg, round_to: "0 {egg}" }, salt] });
  const steps = await cook("batter", "blend", "1/2 [cup_us]");
  expect(steps.find((step) => step.node === "mix")?.ingredients).toContainEqual({ name: "egg", amount: "½ egg" });
});

test("reading a Cook keeps pinches when the blend's salt fact starts at zero", async () => {
  const conversions = [{ qty: "0 {pinch}", equals: "1 [tsp_us]" }];
  const cook = await setup({ products: [egg, { ...salt, conversions }] });
  const steps = await cook("batter", "blend", "2 [cup_us]");
  expect(steps.find((step) => step.node === "mix")?.ingredients).toContainEqual({
    name: "table salt",
    amount: "4 pinches",
  });
});

test.each(["100 %", "1/2 [cup_us]"])("a whole draw of %s lists blend ingredients", async (qty) => {
  const version = batterWithDraw({ from: "base", qty });
  const measured = Version.parse({
    ...version,
    implementation: {
      ...version.implementation,
      nodes: version.implementation.nodes.map((node) =>
        node.kind === "choice"
          ? {
              ...node,
              options: {
                ...node.options,
                blend: { ...node.options["blend"], product: localReferenceId("p", "pancake-mix"), qty: "1/2 [cup_us]" },
              },
            }
          : node,
      ),
    },
  });
  const cook = await setup({ versions: [measured] });
  const steps = await cook("batter", "blend");
  const ingredients = steps.find((step) => step.node === "mix")?.ingredients;
  expect(ingredients).toContainEqual({ name: "oat flour", amount: "10 g" });
  expect(ingredients?.map((ingredient) => ingredient.name)).not.toContain("pancake mix");
});
