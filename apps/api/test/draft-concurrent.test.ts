import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { localReferenceId, FORMAT, Version, versionId } from "@honestonions/recipe-schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { commitVersions } from "../src/commit.ts";
import { createHousehold } from "../src/household.ts";
import { getRef, moveRefIn } from "../src/objects.ts";

const ORIGIN = "http://localhost";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

function recipe(message: string, parents: string[] = []) {
  const body = Version.parse({
    format: FORMAT,
    implementation: {
      id: "soup",
      params: {},
      produces: [{ port: "out", product: localReferenceId("p", "soup") }],
      nodes: [{ id: "water", kind: "input", product: localReferenceId("p", "water"), qty: "1 g" }],
      outputs: { out: { from: "water" } },
    },
    parents,
    lock: {},
    meta: { message },
  });
  return { id: versionId(body), body };
}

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
  const draft = (method: "GET" | "DELETE", query = "") =>
    app.request(`/api/v1/recipes/soup/draft${query}`, { method, headers: { Cookie: session, Origin: ORIGIN } });
  const head = recipe("head");
  const first = recipe("first", [head.id]);
  const replacement = recipe("replacement", [head.id]);
  const name = "draft/soup";
  const stored = await commitVersions(db, householdId, {
    versions: [head, first, replacement],
    moves: [
      { name: "soup", expected: null, target: head.id },
      { name, expected: null, target: first.id },
    ],
  });
  expect(stored.ok).toBe(true);
  await withNamespace(db, householdId, (tx) =>
    tx.insert(schema.sources).values({
      namespaceId: householdId,
      id: "src-soup",
      ref: "soup",
      body: { source: {}, ingredients: ["Stock"], directions: ["Heat."] },
    }),
  );

  return { db, householdId, draft, head, first, replacement, name };
}

test("a replacement between opening and rejecting a draft survives the stale rejection", async () => {
  const { db, householdId, draft, first, replacement, name, head } = await setup();
  const opened = await draft("GET");
  expect(await opened.json()).toMatchObject({ draft: first.id, target: head.id });

  const moved = await withNamespace(db, householdId, (tx) =>
    moveRefIn(tx, householdId, { name, expected: first.id, target: replacement.id }),
  );
  expect(moved.ok).toBe(true);

  const rejected = await draft("DELETE", `?expected=${first.id}`);
  expect.soft(rejected.status).toBe(409);
  expect(await (await draft("GET")).json()).toMatchObject({ draft: replacement.id, target: head.id });
  expect((await draft("DELETE", `?expected=${replacement.id}`)).status).toBe(204);
  expect((await draft("GET")).status).toBe(404);
  expect((await draft("DELETE", `?expected=${replacement.id}`)).status).toBe(404);
  expect(await getRef(db, householdId, "soup")).toEqual({ name: "soup", target: head.id, seq: 1 });
});

test("an invalid or repeated expected id cannot discard a draft", async () => {
  const { draft, first, replacement } = await setup();
  for (const query of ["?expected=", `?expected=${first.id}&expected=${replacement.id}`]) {
    const rejected = await draft("DELETE", query);
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).toMatchObject({ errors: [{ pointer: "/query/expected" }] });
  }
  expect(await (await draft("GET")).json()).toMatchObject({ draft: first.id });
});

test.each([
  { guarded: true, status: 409 },
  { guarded: false, status: 404 },
])("a replacement during DELETE survives (guarded=$guarded)", async ({ guarded, status }) => {
  const { db, householdId, draft, head, first, replacement, name } = await setup();
  const { rejection } = await withNamespace(db, householdId, async (tx) => {
    // The route can read the original draft, but its DELETE must wait for this transaction.
    await tx.select().from(schema.refs).where(eq(schema.refs.name, name)).for("update");
    const rejection = draft("DELETE", guarded ? `?expected=${first.id}` : "");
    const blockedByThisTransaction = sql`
      select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
    `;
    await expect.poll(async () => (await tx.execute(blockedByThisTransaction)).rowCount, { timeout: 5_000 }).toBe(1);
    const moved = await moveRefIn(tx, householdId, { name, expected: first.id, target: replacement.id });
    expect(moved.ok).toBe(true);
    return { rejection };
  });

  expect.soft((await rejection).status).toBe(status);
  const review = await draft("GET");
  expect(review.status).toBe(200);
  expect(await review.json()).toMatchObject({
    draft: replacement.id,
    target: head.id,
    version: replacement.body,
    source: { id: "src-soup" },
  });
  expect(await getRef(db, householdId, "soup")).toEqual({ name: "soup", target: head.id, seq: 1 });
});
