import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { localReferenceId, FORMAT, Version, versionId } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { moveRef, putVersion } from "../src/objects.ts";

const ORIGIN = "http://localhost";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

const stock = (water: string, salt: string) =>
  Version.parse({
    format: FORMAT,
    implementation: {
      id: "stock",
      params: {
        batch: { kind: "scale", default: "100 g" },
        amount: { kind: "quantity", default: "2 g" },
        texture: { kind: "state", default: "smooth" },
      },
      produces: [{ port: "out", product: localReferenceId("p", "stock") }],
      nodes: [
        { id: "water", kind: "input", product: localReferenceId("p", "water"), qty: water },
        {
          id: "salt",
          kind: "use",
          product: localReferenceId("p", "salt"),
          qty: salt,
          measured: "after",
          select: { buy: {} },
        },
        { id: "mix", kind: "op", technique: localReferenceId("t", "mix"), text: "Mix.", in: ["water", "salt"] },
      ],
      outputs: { out: { from: "mix" } },
    },
    parents: [],
    lock: {},
  });

async function setup(child: Version) {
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
  const cookie = signUp.headers
    .getSetCookie()
    .map((part) => part.split(";")[0])
    .join("; ");
  const post = (path: string, body: unknown) =>
    app.request(`/api/v1${path}`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const view = (ref: string) => app.request(`/api/v1/recipes/${ref}/view`, { headers: { Cookie: cookie } });

  // Store both Versions directly so the test exercises expansion independently of save validation.
  const store = async (version: Version) => {
    const id = versionId(version);
    const name = version.implementation.id;
    expect(await putVersion(db, household, id, version)).toEqual({ ok: true, id });
    expect(await moveRef(db, household, { name, expected: null, target: id })).toMatchObject({ ok: true });
    return id;
  };
  const soup = Version.parse({
    format: FORMAT,
    implementation: {
      id: "soup",
      params: {},
      produces: [{ port: "out", product: localReferenceId("p", "soup") }],
      nodes: [
        {
          id: "base",
          kind: "use",
          product: localReferenceId("p", "stock"),
          qty: "100 g",
          measured: "after",
          select: { implementation: "stock" },
        },
      ],
      outputs: { out: { from: "base" } },
    },
    parents: [],
    lock: { base: await store(child) },
  });
  await store(soup);
  return { db, household, post, view, soup };
}

describe.each([
  { recipe: stock("$missing", "$amount"), issue: "stock/water: unknown param $missing" },
  { recipe: stock("$batch", "$texture"), issue: "stock/salt: state param $texture is not a quantity" },
])("$issue", ({ recipe, issue }) => {
  test.each(["stock", "soup"])("viewing %s reports the issue without expanding", async (ref) => {
    const { view } = await setup(recipe);
    const res = await view(ref);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ issues: [issue], expanded: null, graph: null });
  });

  test("checking a draft reports the issue in its locked sub-recipe", async () => {
    const { post, soup } = await setup(recipe);
    const res = await post("/recipes/soup/check", soup);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ issues: [issue] });
  });

  describe.each(["/cooks", "/grocery/from-recipe"])("POST %s", (path) => {
    test.each(["stock", "soup"])("refuses %s and stores nothing", async (ref) => {
      const { db, household, post } = await setup(recipe);
      const res = await post(path, path === "/cooks" ? { ref, serveBy: "2026-12-25T18:00:00Z" } : { ref });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        type: "https://honestonions.org/problems/validation-failed",
        errors: [{ pointer: "/body/ref", code: "custom" }],
      });
      await withNamespace(db, household, async (tx) => {
        expect(await tx.$count(schema.cooks)).toBe(0);
        expect(await tx.$count(schema.householdSyncRows)).toBe(0);
      });
    });
  });
});

test.each(["stock", "soup"])("%s expands scale and quantity references", async (ref) => {
  const { view } = await setup(stock("$batch", "$amount"));
  const res = await view(ref);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    issues: [],
    expanded: expect.stringContaining("100 g"),
    graph: { nodes: expect.arrayContaining([expect.objectContaining({ kind: "input" })]) },
    shopping: expect.arrayContaining([
      expect.objectContaining({ product: localReferenceId("p", "salt"), totals: ["2 g"] }),
    ]),
  });
});
