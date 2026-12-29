import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { buildLibrary, expand } from "@honestonions/engines/core";
import { Bundle, FORMAT, localReferenceId, Version, versionId } from "@honestonions/recipe-schema";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { commitVersions } from "../src/commit.ts";
import { createHousehold } from "../src/household.ts";
import { prepareNutrition } from "../src/nutrition.ts";
import { nutritionFromEnv } from "../src/nutrition-setup.ts";
import { RecipeViewSchema } from "../src/routes/library.ts";

const product = (slug: string) => localReferenceId("p", slug);
const raw = { doneness: "raw" };
const cooked = { doneness: "cooked" };
const steamed = { ...cooked, method: "steamed" };
const products = [
  ...["first", "third"].map((slug) => ({ id: product(slug), slug, name: slug })),
  {
    id: product("second"),
    slug: "second",
    name: "second",
    state: { doneness: { values: ["raw", "cooked"] }, method: { values: ["steamed"] } },
  },
  { id: product("sample"), slug: "sample", name: "sample", conversions: [{ qty: "1 {serving}", equals: "75 g" }] },
];
const version = Version.parse({
  format: FORMAT,
  implementation: {
    id: "sample",
    produces: [{ port: "out", product: product("sample") }],
    params: { servings: { kind: "scale", default: "2 {serving}" } },
    nodes: [
      { id: "base", kind: "input", product: product("first"), qty: "~25-50 g" },
      {
        id: "extra",
        kind: "choice",
        default: "one",
        options: {
          one: { product: product("second"), qty: "100 g" },
          two: { product: product("third"), qty: "100 g" },
          mixed: {
            inputs: [
              { product: product("second"), state: raw, qty: "100 g" },
              { product: product("second"), state: cooked, qty: "100 g" },
            ],
          },
          steamed: { product: product("second"), state: steamed, qty: "100 g" },
        },
      },
      { id: "mix", kind: "op", technique: localReferenceId("t", "mix"), text: "Mix.", in: ["base", "extra"] },
    ],
    outputs: { out: { from: "mix" } },
  },
  lock: {},
  parents: [],
});

// All identifiers, labels and records are synthetic.
const a = { nutrientId: 1, unit: "mg", name: "Nutrient A" };
const b = { nutrientId: 2, unit: "g", name: "Nutrient B" };
const row = (id: number, unitName: string, amount: number) => ({ nutrient: { id, unitName }, amount });
const first = {
  dataType: "SR Legacy",
  fdcId: 11,
  description: "third",
  foodNutrients: [row(1, "mg", 1.5), row(2, "g", 0), row(3, "g", 100)],
};
const second = { dataType: "SR Legacy", fdcId: 12, foodNutrients: [row(1, "mg", 2), row(2, "g", 1)] };
const reviewed = {
  products: new Map([
    [product("first"), 11],
    [product("second"), 12],
  ]),
  foods: new Map([
    [11, first],
    [12, second],
  ]),
  nutrients: [a, b],
};

const entry = {
  householdId: "10000000-0000-4000-8000-000000000001",
  products: [...reviewed.products].map(([product, fdcId]) => ({ product, fdcId })),
  nutrients: reviewed.nutrients,
  foods: [...reviewed.foods.values()],
};
const stateLink = { product: product("second"), state: steamed, fdcId: 11 };

async function load(text: string) {
  const dir = await mkdtemp(join(tmpdir(), "hon-nutrition-"));
  try {
    const path = join(dir, "private.json");
    await writeFile(path, text);
    return await nutritionFromEnv({ FDC_NUTRITION_FILE: path });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the server does not enable nutrition by default", async () => {
  expect(await nutritionFromEnv({})).toBeUndefined();
  expect(await nutritionFromEnv({ FDC_NUTRITION_FILE: "  " })).toBeUndefined();
});

test.each([
  ["malformed JSON", "private.json"],
  ["invalid household", JSON.stringify([{ ...entry, householdId: "other" }])],
  ["invalid product", JSON.stringify([{ ...entry, products: [{ product: "first", fdcId: 11 }] }])],
  ["blank unit", JSON.stringify([{ ...entry, nutrients: [{ ...a, unit: " " }] }])],
  ["unavailable food", JSON.stringify([{ ...entry, foods: [first] }])],
  ["unsupported data", JSON.stringify([{ ...entry, foods: [first, { ...second, dataType: "Branded" }] }])],
  ["duplicate household", JSON.stringify([entry, entry])],
  ["duplicate food", JSON.stringify([{ ...entry, foods: [first, first, second] }])],
  ["duplicate product", JSON.stringify([{ ...entry, products: [...entry.products, ...entry.products] }])],
  ["empty state", JSON.stringify([{ ...entry, products: [{ ...stateLink, state: {} }] }])],
  ["blank state value", JSON.stringify([{ ...entry, products: [{ ...stateLink, state: { doneness: " " } }] }])],
  ["state alternatives", JSON.stringify([{ ...entry, products: [{ ...stateLink, state: { doneness: ["raw"] } }] }])],
  ["unavailable state food", JSON.stringify([{ ...entry, products: [{ ...stateLink, fdcId: 13 }] }])],
  [
    "duplicate state despite reversed dimensions",
    JSON.stringify([
      { ...entry, products: [stateLink, { ...stateLink, state: { method: "steamed", ...cooked }, fdcId: 12 }] },
    ]),
  ],
  ["duplicate nutrient", JSON.stringify([{ ...entry, nutrients: [a, a] }])],
])("startup refuses %s without exposing private settings", async (_, text) => {
  await expect(load(text)).rejects.toThrow(
    /^FDC_NUTRITION_FILE (must point to a readable local JSON file|contains (invalid household nutrition data|duplicate IDs|a link to a missing food))$/,
  );
});

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

test("the same recipe uses only the signed-in household's reviewed links, at the cook's scale and choice", async () => {
  const { db } = await server.freshDatabase();
  const baseURL = "http://localhost";
  const auth = createAuth({ db, secret: "test-secret-that-is-at-least-32-characters", baseURL });
  const mine = await createHousehold(db, "mine");
  const theirs = await createHousehold(db, "theirs");
  const links = [
    ...entry.products,
    { product: product("second"), state: raw, fdcId: 12 },
    { product: product("second"), state: cooked, fdcId: 11 },
  ];
  const nutrition = await load(JSON.stringify([{ ...entry, products: links, householdId: mine }]));
  if (!nutrition) throw new Error("Expected configured nutrition");
  const app = createApp({ db, auth, logger: { error: () => undefined }, nutrition });
  async function setup(householdId: string) {
    const stored = await commitVersions(db, householdId, {
      products,
      versions: [{ body: version }],
      moves: [{ name: "sample", expected: null, target: versionId(version) }],
    });
    expect(stored.ok).toBe(true);
    const invite = await createInvite(db, { householdId, role: "owner", expiresAt: new Date(Date.now() + 3_600_000) });
    const signup = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseURL },
      body: JSON.stringify({
        name: "owner",
        email: `${householdId}@example.com`,
        password: "correct horse battery",
        invite,
      }),
    });
    expect(signup.status).toBe(200);
    const Cookie = signup.headers
      .getSetCookie()
      .map((part) => part.split(";")[0])
      .join("; ");
    return async (query = "") => {
      const res = await app.request(`/api/v1/recipes/sample/view${query}`, { headers: { Cookie } });
      expect(res.status).toBe(200);
      return RecipeViewSchema.parse(await res.json());
    };
  }
  const view = await setup(mine);
  const other = await setup(theirs);
  expect(await other(`?household=${mine}`)).not.toHaveProperty("nutrition");
  const original = await view();
  expect(original.issues).toEqual([]);
  expect(original.nutrition).toEqual({
    complete: true,
    servings: "2",
    gaps: [],
    totals: [
      { ...a, total: "~19/8-11/4", perServing: "~19/16-11/8" },
      { ...b, total: "~1", perServing: "~1/2" },
    ],
  });
  // The description on food 11 matches "third". That Product has no reviewed link.
  expect((await view("?param=servings%3D4%20%7Bserving%7D&choose=extra%3Dtwo")).nutrition).toEqual({
    complete: false,
    servings: "4",
    totals: [
      { ...a, total: "~3/4-3/2", perServing: "~3/16-3/8" },
      { ...b, total: "~0", perServing: "~0" },
    ],
    gaps: [{ path: "extra:two", product: product("third"), name: "third", reason: "unmapped-product" }],
  });
  expect((await view("?choose=extra%3Dinvalid")).nutrition?.complete).toBe(false);
  // The two 100 g ingredients share a Product. Their reviewed states contribute 2 and 3/2 mg.
  expect((await view("?choose=extra%3Dmixed")).nutrition).toEqual({
    complete: true,
    servings: "2",
    gaps: [],
    totals: [
      { ...a, total: "~31/8-17/4", perServing: "~31/16-17/8" },
      { ...b, total: "~1", perServing: "~1/2" },
    ],
  });
  expect((await view("?choose=extra%3Dsteamed")).nutrition).toEqual({
    complete: false,
    servings: "2",
    totals: [
      { ...a, total: "~3/8-3/4", perServing: "~3/16-3/8" },
      { ...b, total: "~0", perServing: "~0" },
    ],
    gaps: [
      {
        path: "extra:steamed",
        product: product("second"),
        name: "second [cooked, steamed]",
        reason: "unmapped-product",
      },
    ],
  });
});

test.each([
  { reason: "wrong food identity", record: first },
  { reason: "unsupported data type", record: { ...second, dataType: "Branded" } },
  { reason: "wrong unit", record: { ...second, foodNutrients: [row(1, "g", 4)] } },
  { reason: "conflicting values", record: { ...second, foodNutrients: [row(1, "mg", 2), row(1, "mg", 3)] } },
])("a mapped food with $reason cannot contribute", ({ record }) => {
  const lib = buildLibrary([Bundle.parse({ format: FORMAT, products, implementations: [version.implementation] })]);
  const estimate = prepareNutrition({
    ...reviewed,
    nutrients: [a],
    foods: new Map([
      [11, first],
      [12, record],
    ]),
  });
  expect(estimate(expand(lib, "sample"), lib, [])).toMatchObject({
    complete: false,
    totals: [{ ...a, total: "~3/8-3/4", perServing: "~3/16-3/8" }],
    gaps: [{ product: product("second"), reason: "missing-nutrient", nutrient: a }],
  });
});
