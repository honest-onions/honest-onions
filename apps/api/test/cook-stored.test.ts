// Target: apps/api/test/cook-stored.test.ts
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import {
  buildEquipmentRegistry,
  buildLibrary,
  expand,
  resolveEquipment,
  wrapLibrary,
} from "@honestonions/engines/core";
import { type Progress, replan, schedule, stationDataOf } from "@honestonions/engines/schedule";
import { Bundle, EquipmentSnapshot, EquipmentTypes, FORMAT, versionId } from "@honestonions/recipe-schema";
import { loadLexicon } from "@honestonions/techniques";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { saveKitchenProfile } from "../src/kitchen.ts";
import { moveRef, putVersion } from "../src/objects.ts";
import { loadRecipe } from "../src/recipes.ts";

const ORIGIN = "http://localhost";
const SERVE_BY = "2026-12-25T18:00:00.000Z";
const HOUR = 3600;

const fixture = (name: string) =>
  Bundle.parse(JSON.parse(readFileSync(new URL(`../../../fixtures/recipes/${name}.json`, import.meta.url), "utf8")));
const reference = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../packages/reference-data/${path}`, import.meta.url), "utf8"));
const registry = buildEquipmentRegistry(EquipmentTypes.parse(reference("equipment-types.json")).equipment_types);
const kitchen = resolveEquipment(EquipmentSnapshot.parse(reference("kitchens/typical-us-apartment.json")), registry);
const emptyProfile = EquipmentSnapshot.parse({ format: FORMAT, id: "empty", name: "Empty", items: [] });
const stations = stationDataOf(reference("stations.json"));
const opts = { mode: "jit" as const, equipment: { kitchen, registry }, lexicon: loadLexicon(), stations };

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

interface Task {
  node: string;
  stored?: string;
  defaulted?: true;
}

/** A household that holds a fixture file's recipes, with a Cook of `recipe` started for `SERVE_BY`. */
async function setup(file: string, recipe: string) {
  const bundle = fixture(file);
  const database = await server.freshDatabase();
  const auth = createAuth({ db: database.db, secret: "test-secret-that-is-at-least-32-characters", baseURL: ORIGIN });
  const app = createApp({ logger: { error: () => undefined }, auth, db: database.db });
  const household = await createHousehold(database.db, "mine");
  const expiresAt = new Date(Date.now() + 3_600_000);
  const invite = await createInvite(database.db, { expiresAt, householdId: household, role: "owner" });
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
  await withNamespace(database.db, household, async (tx) => {
    for (const product of bundle.products ?? [])
      await tx.insert(schema.products).values({ namespaceId: household, id: product.id, body: product });
  });
  let target: string | undefined;
  for (const [name, { version }] of wrapLibrary(buildLibrary([bundle])).versions) {
    const id = versionId(version);
    expect(await putVersion(database.db, household, id, version)).toEqual({ ok: true, id });
    expect(await moveRef(database.db, household, { name, expected: null, target: id })).toMatchObject({ ok: true });
    if (name === recipe) target = id;
  }
  if (target === undefined) throw new Error(`no Version of ${recipe}`);
  const headers = { Cookie: session, Origin: ORIGIN, "Content-Type": "application/json" };
  const startCook = async () => {
    const created = await app.request("/api/v1/cooks", {
      method: "POST",
      headers,
      body: JSON.stringify({ ref: recipe, serveBy: SERVE_BY }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    return id;
  };
  const id = await startCook();
  const get = async (path: string): Promise<unknown> => {
    const res = await app.request(path, { headers });
    expect(res.status).toBe(200);
    return await res.json();
  };
  /** The same Cook as the engines see it: its planned timeline, and the replan of it. */
  const loaded = await loadRecipe(database.db, household, target);
  if (loaded === undefined) throw new Error("no recipe");
  const expansion = expand(loaded.library, loaded.root, {});
  const planned = schedule(expansion, loaded.library, opts);
  const expected = (progress: Progress, equipment = opts.equipment) =>
    replan(expansion, loaded.library, planned, progress, { ...opts, equipment });
  const confirmKitchen = async (expected: string | null, snapshot: unknown) => {
    const res = await app.request("/api/v1/household/kitchen", {
      method: "PUT",
      headers,
      body: JSON.stringify({ expected, snapshot }),
    });
    expect(res.status).toBe(200);
    const { revision } = (await res.json()) as { revision: string };
    expect(revision).toBeTypeOf("string");
    return revision;
  };
  return { id, get, planned, expected, database, household, startCook, confirmKitchen };
}

describe("a stored Cook's timeline", () => {
  test("serves both rounds of cake instructions under their distinct task paths", async () => {
    const { id, get, planned } = await setup("baking", "devils-food-cake-bravetart");
    const out = (await get(`/api/v1/cooks/${id}`)) as { steps: { node: string; text: string }[] };
    expect(out.steps.map((s) => s.node)).toEqual(planned.tasks.map((t) => t.node));
    const text = new Map(out.steps.map((s) => [s.node, s.text]));
    expect(text.get("bake#2")).toMatch(/^Round 2, 1 of 3 portions\. Put one portion/);
    expect(text.get("cool#2")).toMatch(/^Round 2, 1 of 3 portions\. Cool the layers/);
    expect(text.get("bake")).toMatch(/^Round 1, 2 of 3 portions\. Put one portion/);
    expect(text.get("cool")).toMatch(/^Round 1, 2 of 3 portions\. Cool the layers/);
    expect(text.get("frost")).toMatch(/^Level the layers/);
  });

  test("binds resolved equipment at creation and keeps it private", async () => {
    const { database, household, id, get } = await setup("baking", "devils-food-cake-bravetart");
    const [row] = await withNamespace(database.db, household, (tx) =>
      tx.select({ timeline: schema.cooks.timeline }).from(schema.cooks).where(eq(schema.cooks.id, id)),
    );
    expect(row?.timeline).toHaveProperty("equipment", kitchen);
    expect((await get(`/api/v1/cooks/${id}`)) as object).not.toHaveProperty("timeline.equipment");
  });

  test("uses the confirmed household inventory for new Cooks and leaves prior Cooks alone", async () => {
    const { database, household, id, get, planned, startCook, confirmKitchen } = await setup(
      "baking",
      "devils-food-cake-bravetart",
    );
    const before = await get(`/api/v1/cooks/${id}/replan?at=${SERVE_BY}`);
    const revision = await confirmKitchen(null, emptyProfile);
    const next = await startCook();
    const cook = (await get(`/api/v1/cooks/${next}`)) as { kitchen: string; timeline: { tasks: Task[] } };
    expect(cook.kitchen).toBe(emptyProfile.id);
    expect(cook.timeline.tasks).not.toEqual(planned.tasks);
    expect(cook.timeline).not.toHaveProperty("equipment");
    const [row] = await withNamespace(database.db, household, (tx) =>
      tx.select({ timeline: schema.cooks.timeline }).from(schema.cooks).where(eq(schema.cooks.id, next)),
    );
    expect(row?.timeline).toHaveProperty("equipment", resolveEquipment(emptyProfile, registry));
    expect(await get(`/api/v1/cooks/${id}/replan?at=${SERVE_BY}`)).toEqual(before);

    const path = `/api/v1/cooks/${next}/replan?at=${SERVE_BY}`;
    const bound = await get(path);
    const template = reference("kitchens/typical-us-apartment.json");
    expect(await confirmKitchen(revision, template)).not.toBe(revision);
    expect(await get(path)).toEqual(bound);
    expect(await get(`/api/v1/cooks/${await startCook()}`)).toMatchObject({ timeline: { tasks: planned.tasks } });
  });

  test("uses the stored inventory on replan and preserves the legacy default without a snapshot", async () => {
    const { database, household, id, get, expected } = await setup("baking", "devils-food-cake-bravetart");
    const path = `/api/v1/cooks/${id}/replan?at=${SERVE_BY}`;
    const before = await get(path);
    const [row] = await withNamespace(database.db, household, (tx) =>
      tx.select({ timeline: schema.cooks.timeline }).from(schema.cooks).where(eq(schema.cooks.id, id)),
    );
    const { equipment: _bound, ...original } = row!.timeline as Record<string, unknown>;
    const setTimeline = (timeline: unknown) =>
      withNamespace(database.db, household, (tx) =>
        tx.update(schema.cooks).set({ timeline }).where(eq(schema.cooks.id, id)),
      );
    // A previously bound kitchen without appliances differs from the server's current template.
    const empty = { ...kitchen, items: [] };
    await setTimeline({ ...original, equipment: empty });
    const rebound = await get(path);
    const want = expected({ now: 0, done: [], running: [] }, { kitchen: empty, registry });
    expect(rebound).toMatchObject({ tasks: want.tasks, issues: want.issues });
    expect(rebound).not.toEqual(before);
    expect(await saveKitchenProfile(database.db, household, { expected: null, snapshot: emptyProfile })).toMatchObject({
      ok: true,
    });
    await setTimeline(original);
    expect(await get(path)).toEqual(before);
  });

  test("reconstructs whole-ahead cleaning dependencies on a Cook without a known placement", async () => {
    const { database, household, id, get, planned, expected } = await setup("plated", "jelly-of-quail-fat-duck");
    expect(planned.cleaningVariant).toBe("whole");
    expect(await get(`/api/v1/cooks/${id}`)).not.toHaveProperty("timeline.cleaningVariant");
    const [row] = await withNamespace(database.db, household, (tx) =>
      tx.select({ timeline: schema.cooks.timeline }).from(schema.cooks).where(eq(schema.cooks.id, id)),
    );
    const { cleaningVariant: _saved, ...legacy } = row!.timeline as Record<string, unknown>;
    const now = planned.tasks[0]!.start;
    const at = new Date(Date.parse(SERVE_BY) + now * 1000).toISOString();
    const want = expected({ now, done: [], running: [] });
    expect(want.tasks).toEqual(planned.tasks);
    for (const timeline of [legacy, { ...legacy, cleaningVariant: "future" }]) {
      await withNamespace(database.db, household, (tx) =>
        tx.update(schema.cooks).set({ timeline }).where(eq(schema.cooks.id, id)),
      );
      const replay = await get(`/api/v1/cooks/${id}/replan?at=${encodeURIComponent(at)}`);
      expect(replay).toMatchObject({ tasks: want.tasks, issues: want.issues, moved: [] });
    }
  });

  test("keeps the condition a step's output is stored in", async () => {
    const { id, get, planned } = await setup("plated", "rum-spheres-alinea");
    expect(planned.tasks.some((task) => task.stored === "fridge")).toBe(true);
    const out = (await get(`/api/v1/cooks/${id}`)) as { timeline: { tasks: Task[] } };
    expect(out.timeline.tasks).toEqual(planned.tasks);
  });

  test("keeps that a step's time and attention are defaults", async () => {
    const { id, get, planned } = await setup("baking", "devils-food-cake-bravetart");
    expect(planned.tasks.some((task) => task.defaulted)).toBe(true);
    const out = (await get(`/api/v1/cooks/${id}`)) as { timeline: { tasks: Task[] } };
    expect(out.timeline.tasks).toEqual(planned.tasks);
  });

  test("replans a recipe with a stored output as the engines replan their own timeline", async () => {
    const { id, get, planned, expected } = await setup("plated", "rum-spheres-alinea");
    const first = planned.tasks[0];
    if (first === undefined) throw new Error("no tasks");
    const now = first.start - 24 * HOUR;
    const at = new Date(Date.parse(SERVE_BY) + now * 1000).toISOString();
    const out = (await get(`/api/v1/cooks/${id}/replan?at=${encodeURIComponent(at)}`)) as {
      tasks: Task[];
      issues: string[];
    };
    const want = expected({ now, done: [], running: [] });
    expect(out.tasks).toEqual(want.tasks);
    expect(out.issues).toEqual(want.issues);
  });
});
