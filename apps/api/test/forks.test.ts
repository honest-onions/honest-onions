import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { applyDiff, diff } from "@honestonions/engines/core";
import { localReferenceId, canonicalVersion, FORMAT, Version, versionId } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { getRef, getVersion } from "../src/objects.ts";
import { openApiDocument } from "../src/openapi.ts";
import { ForkLineageSchema } from "../src/routes/forks.ts";

const ORIGIN = "http://localhost";
const PROBLEMS = "https://honestonions.org/problems/";

let server: TestServer;

beforeAll(async () => {
  server = await startTestServer();
}, 60_000);

afterAll(async () => {
  await server.stop();
});

/** A recipe whose quantity changes produce a semantic diff. */
function version(message: string, qty = "1 g", parents: string[] = []): Version {
  return Version.parse({
    format: FORMAT,
    implementation: {
      id: "toast",
      params: {},
      produces: [{ port: "out", product: localReferenceId("p", "p") }],
      nodes: [{ id: "water", kind: "input", product: localReferenceId("p", "water"), qty }],
      outputs: { out: { from: "water" } },
    },
    parents,
    lock: {},
    meta: { message },
  });
}

/** A separate recipe whose sub-recipe Lock names one particular toast Version. */
function pinnedParent(target: string): Version {
  return Version.parse({
    format: FORMAT,
    implementation: {
      id: "breakfast",
      params: {},
      produces: [{ port: "out", product: localReferenceId("p", "p") }],
      nodes: [
        {
          id: "toast",
          kind: "use",
          measured: "before",
          product: localReferenceId("p", "p"),
          select: { implementation: "toast" },
          qty: "1 g",
        },
      ],
      outputs: { out: { from: "toast" } },
    },
    parents: [],
    lock: { toast: target },
    meta: { message: "Pinned breakfast" },
  });
}

/** An expected first-parent history, newest first. */
function historyOf(...versions: Version[]) {
  return {
    versions: versions.map((body) => ({ id: versionId(body), version: canonicalVersion(body) })),
  };
}

/** A fresh database and two independent household sessions. */
async function setup() {
  const database = await server.freshDatabase();
  const db = database.db;
  const auth = createAuth({
    db,
    secret: "test-secret-that-is-at-least-32-characters",
    baseURL: ORIGIN,
  });
  const app = createApp({ logger: { error: () => undefined }, auth, db });

  const owner = async (name: string) => {
    const id = await createHousehold(db, name);
    const expiresAt = new Date(Date.now() + 3_600_000);
    const invite = await createInvite(db, { expiresAt, householdId: id, role: "owner" });
    const res = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({
        name,
        email: `${name}@example.com`,
        password: "correct horse battery",
        invite,
      }),
    });
    expect(res.status).toBe(200);

    const cookie = res.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0])
      .join("; ");

    return { id, cookie };
  };

  const mine = await owner("mine");
  const theirs = await owner("theirs");

  const get = (path: string, session = mine.cookie) => app.request(`/api/v1${path}`, { headers: { Cookie: session } });

  const post = (path: string, body: unknown, session = mine.cookie) =>
    app.request(`/api/v1${path}`, {
      method: "POST",
      headers: { Cookie: session, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const save = (ref: string, body: Version, session = mine.cookie) =>
    post(`/recipes/${encodeURIComponent(ref)}/versions`, body, session);

  const fork = (upstream: string, expected: string, destination: string, session = mine.cookie) =>
    post("/forks", { upstream, expected, fork: destination }, session);

  const lineage = (ref: string, session = mine.cookie) =>
    get(`/forks/lineage?fork=${encodeURIComponent(ref)}`, session);

  const history = async (ref: string) => {
    const response = await get(`/recipes/${encodeURIComponent(ref)}/history`);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    return body;
  };

  const object = async (id: string) => {
    const response = await get(`/objects/${encodeURIComponent(id)}`);
    expect(response.status).toBe(200);
    return Version.parse(await response.json());
  };

  return { db, app, mine, theirs, get, post, save, fork, lineage, history, object };
}

/** Checks the HTTP status and the problem type. */
async function problemOf(response: Response, status: number, slug: string): Promise<unknown> {
  expect(response.status).toBe(status);
  const body: unknown = await response.json();
  expect(body).toMatchObject({ type: `${PROBLEMS}${slug}` });
  return body;
}

describe("household recipe forks", () => {
  test("a fork shares the complete original history and creates no Version", async () => {
    const { db, mine, save, fork, lineage, history } = await setup();
    const first = version("first");
    const base = version("second", "2 g", [versionId(first)]);
    const id = versionId(base);

    expect((await save("breakfast/toast", first)).status).toBe(201);
    expect((await save("breakfast/toast", base)).status).toBe(201);

    const expected = {
      base: id,
      upstream: { name: "breakfast/toast", target: id, seq: 2 },
      fork: { name: "experiments/toast", target: id, seq: 1 },
    };

    const created = await fork("breakfast/toast", id, "experiments/toast");
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(expected);

    const read = await lineage("experiments/toast");
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(expected);

    expect(await history("breakfast/toast")).toEqual(historyOf(base, first));
    expect(await history("experiments/toast")).toEqual(historyOf(base, first));

    const objects = await withNamespace(db, mine.id, (tx) => tx.select({ id: schema.objects.id }).from(schema.objects));
    expect(objects).toHaveLength(2);
    expect(objects).toEqual(expect.arrayContaining([{ id: versionId(first) }, { id }]));
  });

  test("editing a fork moves only its ref and preserves the original content and parent Lock", async () => {
    const { db, mine, get, save, fork, lineage, history, object } = await setup();
    const first = version("first");
    const base = version("base", "2 g", [versionId(first)]);
    const id = versionId(base);
    const parent = pinnedParent(id);
    const parentId = versionId(parent);

    expect((await save("toast", first)).status).toBe(201);
    expect((await save("toast", base)).status).toBe(201);
    expect((await save("breakfast", parent)).status).toBe(201);

    const sourceBefore = await (await get("/recipes/toast")).json();
    const parentBefore = await (await get("/recipes/breakfast")).json();

    expect((await fork("toast", id, "variation")).status).toBe(201);

    const edited = version("fork edit", "3 g", [id]);
    const editedId = versionId(edited);
    const saved = await save("variation", edited);

    expect(saved.status).toBe(201);
    expect(await saved.json()).toEqual({ id: editedId, seq: 2 });

    expect(await (await get("/recipes/toast")).json()).toEqual(sourceBefore);
    expect(await (await get("/recipes/breakfast")).json()).toEqual(parentBefore);
    expect(await object(id)).toEqual(canonicalVersion(base));
    expect(await object(parentId)).toEqual(canonicalVersion(parent));
    expect((await object(parentId)).lock).toEqual({ toast: id });

    expect(await history("toast")).toEqual(historyOf(base, first));
    expect(await history("variation")).toEqual(historyOf(edited, base, first));
    expect(await history("breakfast")).toEqual(historyOf(parent));

    expect(await (await lineage("variation")).json()).toEqual({
      base: id,
      upstream: { name: "toast", target: id, seq: 2 },
      fork: { name: "variation", target: editedId, seq: 2 },
    });

    const stale = version("stale fork edit", "4 g", [id]);
    await problemOf(await save("variation", stale), 409, "conflict");

    expect(await getVersion(db, mine.id, versionId(stale))).toBeUndefined();
    expect(await history("variation")).toEqual(historyOf(edited, base, first));
    expect(await history("toast")).toEqual(historyOf(base, first));
    expect(await history("breakfast")).toEqual(historyOf(parent));
  });

  test("later upstream edits retain the common base for independent semantic diffs", async () => {
    const { save, fork, lineage, object, history } = await setup();
    const base = version("base");
    const id = versionId(base);
    const ours = version("fork edit", "2 g", [id]);
    const upstream = version("upstream edit", "3 g", [id]);

    expect((await save("toast", base)).status).toBe(201);
    expect((await fork("toast", id, "variation")).status).toBe(201);
    expect((await save("variation", ours)).status).toBe(201);

    const forkHistory = await history("variation");

    expect((await save("toast", upstream)).status).toBe(201);
    expect(await history("variation")).toEqual(forkHistory);
    expect(await history("variation")).toEqual(historyOf(ours, base));
    expect(await history("toast")).toEqual(historyOf(upstream, base));

    const response = await lineage("variation");
    expect(response.status).toBe(200);
    const origin = ForkLineageSchema.parse(await response.json());

    expect(origin).toEqual({
      base: id,
      upstream: { name: "toast", target: versionId(upstream), seq: 2 },
      fork: { name: "variation", target: versionId(ours), seq: 2 },
    });

    const common = await object(origin.base);
    const forkHead = await object(origin.fork.target);
    const upstreamHead = await object(origin.upstream.target);

    const forkChanges = diff(common, forkHead);
    const upstreamChanges = diff(common, upstreamHead);

    expect(forkChanges.changes).toMatchObject([
      {
        change: "changed",
        entity: { type: "node", node: "water" },
        fields: { qty: { from: "1 g", to: "2 g" } },
      },
    ]);
    expect(upstreamChanges.changes).toMatchObject([
      {
        change: "changed",
        entity: { type: "node", node: "water" },
        fields: { qty: { from: "1 g", to: "3 g" } },
      },
    ]);

    expect(applyDiff(common, forkChanges)).toEqual({
      implementation: forkHead.implementation,
      lock: forkHead.lock,
    });
    expect(applyDiff(common, upstreamChanges)).toEqual({
      implementation: upstreamHead.implementation,
      lock: upstreamHead.lock,
    });
    expect(common).toEqual(canonicalVersion(base));
  });

  test("a moved upstream refuses the stale fork without creating a ref or lineage", async () => {
    const { db, mine, save, fork, lineage, history } = await setup();
    const first = version("first");
    const second = version("second", "2 g", [versionId(first)]);

    expect((await save("toast", first)).status).toBe(201);
    expect((await save("toast", second)).status).toBe(201);

    await problemOf(await fork("toast", versionId(first), "variation"), 409, "conflict");

    expect(await getRef(db, mine.id, "variation")).toBeUndefined();
    await problemOf(await lineage("variation"), 404, "not-found");
    expect(await history("toast")).toEqual(historyOf(second, first));

    expect((await fork("toast", versionId(second), "variation")).status).toBe(201);
  });

  test("an existing destination is never overwritten or adopted as a fork", async () => {
    const { db, mine, save, fork, lineage, history } = await setup();
    const source = version("source");
    const occupied = version("occupied", "5 g");

    expect((await save("toast", source)).status).toBe(201);
    expect((await save("occupied", occupied)).status).toBe(201);

    await problemOf(await fork("toast", versionId(source), "occupied"), 409, "conflict");
    await problemOf(await fork("toast", versionId(source), "toast"), 409, "conflict");

    expect(await getRef(db, mine.id, "occupied")).toEqual({
      name: "occupied",
      target: versionId(occupied),
      seq: 1,
    });
    expect(await history("occupied")).toEqual(historyOf(occupied));
    expect(await history("toast")).toEqual(historyOf(source));
    await problemOf(await lineage("occupied"), 404, "not-found");
    await problemOf(await lineage("toast"), 404, "not-found");
  });

  test("a repeated fork cannot replace the original lineage, even after both heads move", async () => {
    const { save, fork, lineage, history } = await setup();
    const base = version("base");
    const id = versionId(base);
    const ours = version("ours", "2 g", [id]);
    const later = version("later", "3 g", [id]);

    expect((await save("toast", base)).status).toBe(201);
    expect((await fork("toast", id, "variation")).status).toBe(201);
    expect((await save("variation", ours)).status).toBe(201);
    expect((await save("toast", later)).status).toBe(201);

    await problemOf(await fork("toast", versionId(later), "variation"), 409, "conflict");

    expect(await (await lineage("variation")).json()).toEqual({
      base: id,
      upstream: { name: "toast", target: versionId(later), seq: 2 },
      fork: { name: "variation", target: versionId(ours), seq: 2 },
    });
    expect(await history("variation")).toEqual(historyOf(ours, base));
    expect(await history("toast")).toEqual(historyOf(later, base));
  });

  test("two competing upstreams can create only one fork and its matching lineage", async () => {
    const { db, mine, save, fork, lineage } = await setup();
    const one = version("one");
    const two = version("two", "2 g");

    expect((await save("one", one)).status).toBe(201);
    expect((await save("two", two)).status).toBe(201);

    const results = await Promise.all([
      fork("one", versionId(one), "variation"),
      fork("two", versionId(two), "variation"),
    ]);

    expect(results.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 409]);

    const winner = results.find((response) => response.status === 201);
    if (winner === undefined) throw new Error("expected a successful fork");

    const created = ForkLineageSchema.parse(await winner.json());
    const expectedId = created.upstream.name === "one" ? versionId(one) : versionId(two);

    expect(["one", "two"]).toContain(created.upstream.name);
    expect(created.base).toBe(expectedId);
    expect(created.fork).toEqual({ name: "variation", target: expectedId, seq: 1 });
    expect(await getRef(db, mine.id, "variation")).toEqual(created.fork);
    expect(await (await lineage("variation")).json()).toEqual(created);

    const rows = await withNamespace(db, mine.id, (tx) => tx.select().from(schema.forkBases));
    expect(rows).toEqual([
      {
        namespaceId: mine.id,
        fork: "variation",
        upstream: created.upstream.name,
        base: expectedId,
      },
    ]);
  });

  test("another household cannot fork or inspect a private ref even if it holds the same Version", async () => {
    const { db, mine, theirs, save, fork, lineage, get } = await setup();
    const base = version("shared content");
    const id = versionId(base);

    expect((await save("toast", base)).status).toBe(201);
    expect((await fork("toast", id, "variation")).status).toBe(201);
    expect((await save("other", base, theirs.cookie)).status).toBe(201);

    await problemOf(await fork("toast", id, "copy", theirs.cookie), 404, "not-found");
    await problemOf(await lineage("variation", theirs.cookie), 404, "not-found");

    expect(await getRef(db, theirs.id, "copy")).toBeUndefined();
    expect(await getRef(db, mine.id, "copy")).toBeUndefined();

    const invisible = await withNamespace(db, theirs.id, (tx) => tx.select().from(schema.forkBases));
    expect(invisible).toEqual([]);
    expect(await db.select().from(schema.forkBases)).toEqual([]);

    const different = version("their toast", "7 g");
    expect((await save("toast", different, theirs.cookie)).status).toBe(201);

    await problemOf(await fork("toast", id, "variation", theirs.cookie), 409, "conflict");
    expect(await getRef(db, theirs.id, "variation")).toBeUndefined();

    expect((await fork("toast", versionId(different), "variation", theirs.cookie)).status).toBe(201);

    expect(await (await lineage("variation")).json()).toMatchObject({ base: id });
    expect(await (await lineage("variation", theirs.cookie)).json()).toMatchObject({
      base: versionId(different),
    });

    expect(await (await get("/recipes/variation")).json()).toMatchObject({ target: id, seq: 1 });
  });

  test("the database rejects a fork, upstream or base belonging only to another household", async () => {
    const { db, mine, theirs, save } = await setup();
    const local = version("local");
    const foreign = version("foreign", "8 g");

    expect((await save("local", local)).status).toBe(201);
    expect((await save("destination", local)).status).toBe(201);
    expect((await save("foreign", foreign, theirs.cookie)).status).toBe(201);

    const valid = {
      namespaceId: mine.id,
      fork: "destination",
      upstream: "local",
      base: versionId(local),
    };

    for (const row of [
      { ...valid, fork: "foreign" },
      { ...valid, upstream: "foreign" },
      { ...valid, base: versionId(foreign) },
    ]) {
      await expect(withNamespace(db, mine.id, (tx) => tx.insert(schema.forkBases).values(row))).rejects.toMatchObject({
        cause: { code: "23503" },
      });
    }

    expect(await withNamespace(db, mine.id, (tx) => tx.select().from(schema.forkBases))).toEqual([]);
  });

  test("missing sessions and missing upstreams make no changes", async () => {
    const { db, mine, save, fork, lineage } = await setup();
    const base = version("base");
    const id = versionId(base);

    expect((await save("toast", base)).status).toBe(201);

    await problemOf(await fork("toast", id, "variation", ""), 401, "unauthorized");
    await problemOf(await lineage("variation", ""), 401, "unauthorized");
    await problemOf(await fork("missing", id, "variation"), 404, "not-found");
    await problemOf(await lineage("toast"), 404, "not-found");

    expect(await getRef(db, mine.id, "variation")).toBeUndefined();
    expect(await getRef(db, mine.id, "toast")).toEqual({ name: "toast", target: id, seq: 1 });
  });

  test("the canonical ref and content id schemas reject malformed fork requests", async () => {
    const { db, mine, theirs, save, post, get } = await setup();
    const base = version("base");
    const request = { upstream: "toast", expected: versionId(base), fork: "variation" };

    expect((await save("toast", base)).status).toBe(201);

    for (const [field, value] of Object.entries({
      upstream: "Bad Name",
      fork: "Bad Name",
      expected: "not-a-content-id",
    })) {
      const body = await problemOf(await post("/forks", { ...request, [field]: value }), 422, "validation-failed");
      expect(body).toMatchObject({ errors: [{ pointer: `/body/${field}` }] });
    }

    await problemOf(await post("/forks", { ...request, fork: "draft/toast" }), 422, "validation-failed");
    await problemOf(await post("/forks", { ...request, upstream: "draft/toast" }), 422, "validation-failed");
    await problemOf(await post("/forks", { ...request, namespaceId: theirs.id }), 422, "validation-failed");
    await problemOf(await post("/forks", { ...request, expected: null }), 422, "validation-failed");

    for (const path of ["/forks/lineage", "/forks/lineage?fork=Bad%20Name", "/forks/lineage?fork=one&fork=two"]) {
      const body = await problemOf(await get(path), 422, "validation-failed");
      expect(body).toMatchObject({ errors: [{ pointer: "/query/fork" }] });
    }

    expect(await getRef(db, mine.id, "variation")).toBeUndefined();
    expect(await withNamespace(db, mine.id, (tx) => tx.select().from(schema.forkBases))).toEqual([]);
  });

  test("fork creation uses the library JSON request conventions", async () => {
    const { app, mine } = await setup();

    const request = (body: string, type: string) =>
      app.request("/api/v1/forks", {
        method: "POST",
        headers: { Cookie: mine.cookie, Origin: ORIGIN, "Content-Type": type },
        body,
      });

    await problemOf(await request("{", "application/json"), 400, "malformed-request");
    await problemOf(await request("{}", "text/plain"), 415, "unsupported-media-type");
  });

  test("the API document exposes both operations without a ref path parameter", async () => {
    const { app } = await setup();

    expect(openApiDocument(app).paths).toMatchObject({
      "/api/v1/forks": { post: { operationId: "createFork" } },
      "/api/v1/forks/lineage": { get: { operationId: "getForkLineage" } },
    });
  });
});
