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

const stock = Version.parse({
  format: FORMAT,
  implementation: {
    id: "stock",
    params: { amount: { kind: "scale", default: "100 g" } },
    produces: [
      { port: "broth", product: localReferenceId("p", "stock") },
      { port: "solids", product: localReferenceId("p", "vegetables") },
    ],
    nodes: [{ id: "water", kind: "input", product: localReferenceId("p", "water"), qty: "100 g" }],
    outputs: { broth: { from: "water" } },
  },
  parents: [],
  lock: {},
});

const soup = (product: string) =>
  Version.parse({
    format: FORMAT,
    implementation: {
      id: "soup",
      params: {},
      produces: [{ port: "out", product: localReferenceId("p", "soup") }],
      nodes: [
        { id: "base", kind: "use", product, qty: "100 g", measured: "after", select: { implementation: "stock" } },
      ],
      outputs: { out: { from: "base" } },
    },
    parents: [],
    lock: { base: versionId(stock) },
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

  // Older servers stored Versions without the save route's usability checks.
  const store = async (name: string, version: Version) => {
    const id = versionId(version);
    expect(await putVersion(db, household, id, version)).toEqual({ ok: true, id });
    expect(await moveRef(db, household, { name, expected: null, target: id })).toMatchObject({ ok: true });
  };
  await store("stock", stock);
  return { db, household, post, store };
}

describe.each(["/cooks", "/grocery/from-recipe"])("POST %s", (path) => {
  test.each([
    { output: "a root output", product: undefined },
    { output: "a locked sub-recipe's requested output", product: localReferenceId("p", "vegetables") },
    { output: "a locked sub-recipe's unused byproduct", product: localReferenceId("p", "stock") },
  ])("flags the ref and stores nothing when $output is missing", async ({ product }) => {
    const { db, household, post, store } = await setup();
    const ref = product === undefined ? "stock" : "soup";
    if (product !== undefined) await store(ref, soup(product));

    const res = await post(path, path === "/cooks" ? { ref, serveBy: "2026-12-25T18:00:00Z" } : { ref });
    await withNamespace(db, household, async (tx) => {
      expect(await tx.$count(schema.cooks)).toBe(0);
      expect(await tx.$count(schema.householdSyncRows)).toBe(0);
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      type: "https://honestonions.org/problems/validation-failed",
      errors: [{ pointer: "/body/ref", code: "custom" }],
    });
  });
});
