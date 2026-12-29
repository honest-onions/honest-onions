import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { FORMAT, localReferenceId } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHousehold } from "../src/household.ts";
import { loadKitchenProfile, saveKitchenProfile } from "../src/kitchen.ts";
import { registry } from "../src/references.ts";

const oven = registry.byName.get("oven")!.id;
const snapshot = {
  format: FORMAT,
  id: "small",
  name: "Small kitchen",
  items: [
    { type: oven, note: "By the window" },
    { type: oven, count: 2, holds: 1, unattended: true, attributes: { size: "small" } },
  ],
};

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

test("stores only a household's confirmed inventory and resolves its overrides for scheduling", async () => {
  const { db } = await server.freshDatabase();
  const mine = await createHousehold(db, "mine");
  const other = await createHousehold(db, "other");
  const saved = await saveKitchenProfile(db, mine, { snapshot, expected: null });
  expect(saved.ok).toBe(true);
  expect(await loadKitchenProfile(db, mine)).toEqual({
    revision: saved.ok && saved.revision,
    snapshot,
    kitchen: {
      id: snapshot.id,
      name: snapshot.name,
      items: [
        { type: oven, count: 1, holds: 2, unattended: false, attributes: {} },
        { type: oven, count: 2, holds: 1, unattended: true, attributes: { size: "small" } },
      ],
      issues: [],
    },
  });
  expect(await loadKitchenProfile(db, other)).toBeUndefined();
  const profiles = schema.kitchenProfiles;
  expect(await db.select().from(profiles)).toEqual([]);
  expect(await withNamespace(db, other, (tx) => tx.select().from(profiles))).toEqual([]);
  await expect(
    withNamespace(db, mine, (tx) => tx.insert(profiles).values({ namespaceId: other, snapshot })),
  ).rejects.toMatchObject({ cause: { code: "42501" } });
});

test("only one concurrent confirmation from the same revision wins, including first save", async () => {
  const { db } = await server.freshDatabase();
  const household = await createHousehold(db, "mine");
  let expected: string | null = null;
  for (const names of [
    ["First", "Second"],
    ["Third", "Fourth"],
  ]) {
    const results = await Promise.all(
      names.map((name) => saveKitchenProfile(db, household, { snapshot: { ...snapshot, name }, expected })),
    );
    const saved = await loadKitchenProfile(db, household);
    expect(saved?.revision).toBeDefined();
    expect(saved?.revision).not.toBe(expected);
    expect(results).toEqual(
      names.map((name) =>
        name === saved?.snapshot.name ? { ok: true, revision: saved.revision } : { ok: false, reason: "conflict" },
      ),
    );
    expected = saved!.revision;
  }
});

test("rejects invalid equipment, consumables and excessive combined counts without replacing the inventory", async () => {
  const { db } = await server.freshDatabase();
  const household = await createHousehold(db, "mine");
  await saveKitchenProfile(db, household, { snapshot, expected: null });
  const before = await loadKitchenProfile(db, household);
  for (const items of [
    [{ type: oven, count: 0 }],
    [{ type: localReferenceId("e", "unknown-appliance") }],
    [{ type: registry.byName.get("aluminum-foil")!.id }],
    [{ type: oven, count: Number.MAX_SAFE_INTEGER }],
    [{ type: oven, count: 1024 }, { type: oven }],
  ]) {
    expect(
      await saveKitchenProfile(db, household, { snapshot: { ...snapshot, items }, expected: before!.revision }),
    ).toEqual({ ok: false, reason: "invalid" });
  }
  expect(await loadKitchenProfile(db, household)).toEqual(before);
  await withNamespace(db, household, (tx) =>
    tx.update(schema.kitchenProfiles).set({ snapshot: { ...snapshot, items: [{ type: oven, count: 1025 }] } }),
  );
  await expect(loadKitchenProfile(db, household)).rejects.toThrow("invalid stored kitchen profile");
});
