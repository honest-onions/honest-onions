import { randomUUID } from "node:crypto";
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { sync } from "@honestonions/household-sync";
import { localReferenceId, privateProductId } from "@honestonions/recipe-schema";
import { eq } from "drizzle-orm";
import { beforeAll, expect, test } from "vitest";
import { createHousehold } from "../src/household.ts";
import { buildSkuRegistry } from "../src/sku-registry.ts";
import { loadHouseholdSkus, lookupHouseholdSku, saveHouseholdSkus } from "../src/sku-store.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

const { householdSkus, member, products, user } = schema;
const sharedProduct = localReferenceId("p", "oats");
const oats = privateProductId("oats");
const rolled = privateProductId("rolled");
const rice = privateProductId("rice");
const pack = { product: sharedProduct, sku: "small", quantity: "250 g", barcodes: ["001", "1"] };
const attribution = { source: "Synthetic", link: "https://catalog.example.invalid/credit" };
const registry = buildSkuRegistry([pack], { ...attribution, links: [{ barcode: "001", sku: pack.sku }] });
const scan = { barcode: "001", requestedProduct: oats, scanId: "first" };
const empty = { links: [], overrides: [] };
const edit = (snapshot: unknown, expected: string | null = null) => ({ reviewed: true, expected, snapshot });
const invalid = { ok: false, reason: "invalid" };
const conflict = { ok: false, reason: "conflict" };

async function setup() {
  const { db, app, migrator } = await server.freshDatabase();
  const home = await createHousehold(db, "Home");
  const other = await createHousehold(db, "Other");
  const owner = { userId: "alex", householdId: home };
  const cook = { userId: "sam", householdId: home };
  const neighbor = { userId: "jules", householdId: other };
  const members = [owner, cook, neighbor];
  await db
    .insert(user)
    .values(members.map(({ userId }) => ({ id: userId, name: userId, email: userId + "@example.invalid" })));
  await db
    .insert(member)
    .values(members.map((actor) => ({ ...actor, role: actor === cook ? ("cook" as const) : ("owner" as const) })));
  for (const namespaceId of [home, other]) {
    const entries = [
      { id: oats, slug: "oats", name: "Oats" },
      namespaceId === home
        ? { id: rolled, slug: "rolled", name: "Rolled oats", is_a: [oats] }
        : { id: rice, slug: "rice", name: "Rice" },
    ];
    await withNamespace(db, namespaceId, (tx) =>
      tx.insert(products).values(entries.map((body) => ({ namespaceId, id: body.id, body }))),
    );
  }
  const link = { householdId: home, sharedProduct, product: oats };
  const correction = { householdId: home, product: rolled, quantity: "17/13 g", barcodes: ["001", "Box-A"] };
  const proposed = { links: [link], overrides: [correction] };
  const save = (snapshot: unknown, expected: string | null = null, actor = cook) =>
    saveHouseholdSkus(db, actor, registry, edit(snapshot, expected));
  const replace = async (snapshot: unknown, expected: string | null = null) => {
    const saved = await save(snapshot, expected);
    if (!saved?.ok) throw new Error("Expected a successful save");
    return { revision: saved.revision, snapshot: saved.snapshot };
  };
  const review = async () => {
    const reply = await lookupHouseholdSku(db, owner, registry, scan);
    if (reply?.result.status !== "review") throw new Error("Expected one choice");
    const { scope, sku } = reply.result.candidates[0]!;
    return {
      expected: reply.revision,
      choice: { confirmed: true as const, scope, sku, revision: reply.result.revision },
    };
  };
  return { db, app, migrator, home, other, owner, cook, neighbor, link, correction, proposed, save, replace, review };
}

test("a private correction shadows exact aliases only, and explicit package choice never writes stock", async () => {
  const { db, home, owner, cook, proposed, correction, replace, review } = await setup();
  const balance = {
    type: "put" as const,
    opId: randomUUID(),
    rowId: randomUUID(),
    kind: "pantry",
    fields: { product: rolled, qty: "7 g" },
  };
  const before = await sync(db, home, { cursor: 0, ops: [balance] });
  expect(await loadHouseholdSkus(db, cook)).toEqual({ revision: null, snapshot: empty });
  expect(await lookupHouseholdSku(db, cook, registry, scan)).toEqual({
    revision: null,
    result: { status: "needs-mapping", attribution },
  });
  expect(await withNamespace(db, home, (tx) => tx.select().from(householdSkus))).toEqual([]);

  const saved = await replace(proposed);
  const sku = saved.snapshot.overrides[0]!.sku;
  expect(await loadHouseholdSkus(db, owner)).toEqual(saved);
  expect(await withNamespace(db, home, (tx) => tx.select().from(householdSkus))).toStrictEqual([
    {
      namespaceId: home,
      revision: saved.revision,
      snapshot: { links: proposed.links, overrides: [{ ...correction, sku }] },
    },
  ]);
  const candidate = { scope: "household", sku, product: rolled, quantity: "17/13 g" };
  const lookup = async (barcode: string) =>
    (await lookupHouseholdSku(db, owner, registry, { ...scan, barcode }))!.result;
  expect(await lookup("001")).toMatchObject({ status: "review", candidates: [candidate], attribution });
  expect(await lookup("Box-A")).toMatchObject({ status: "review", candidates: [candidate] });
  expect(await lookup("box-a")).toEqual({ status: "unknown" });
  expect(await lookup("1")).toMatchObject({
    status: "review",
    candidates: [{ scope: "shared", product: oats, quantity: "250 g" }],
  });
  const action = await review();
  expect(await lookupHouseholdSku(db, owner, registry, scan, action)).toEqual({
    revision: saved.revision,
    result: { status: "confirmed", householdId: home, scan, pack: candidate, attribution },
  });
  const refreshed = buildSkuRegistry([]);
  expect((await lookupHouseholdSku(db, owner, refreshed, scan, action))!.result).toEqual({ status: "stale" });
  expect((await lookupHouseholdSku(db, owner, refreshed, scan))!.result).toMatchObject({
    status: "review",
    candidates: [candidate],
  });
  expect(await loadHouseholdSkus(db, cook)).toEqual(saved);
  expect(await sync(db, home, { cursor: 0, ops: [] })).toEqual(before);
});

test("a barcode change retains the SKU, while a different size or Product needs a fresh one", async () => {
  const { db, owner, link, correction, proposed, save, replace, review } = await setup();
  const first = await replace(proposed);
  const action = await review();
  const original = first.snapshot.overrides[0]!;
  const aliases = { ...original, barcodes: ["001", "New"] };
  for (const patch of [{ quantity: "2 g" }, { product: oats }, { sku: pack.sku }]) {
    expect(await save({ links: [], overrides: [{ ...aliases, ...patch }] }, first.revision)).toEqual(invalid);
  }
  const second = await replace({ links: [link], overrides: [aliases] }, first.revision);
  expect(second.revision).not.toBe(first.revision);
  expect(second.snapshot.overrides).toEqual([aliases]);
  // The candidate for 001 is identical. A stale private revision still invalidates confirmation.
  expect((await lookupHouseholdSku(db, owner, registry, scan, action))!.result).toEqual({
    status: "stale",
    attribution,
  });
  const replacement = await replace(
    { links: [link], overrides: [{ ...correction, quantity: "2 g" }] },
    second.revision,
  );
  expect(replacement.snapshot.overrides[0]!.sku).not.toBe(original.sku);
  expect(await save(first.snapshot, replacement.revision)).toEqual(invalid);
  const shared = await replace({ links: [link], overrides: [] }, replacement.revision);
  expect((await lookupHouseholdSku(db, owner, registry, scan))!.result).toMatchObject({
    status: "review",
    candidates: [{ scope: "shared", sku: "small" }],
  });
  const removed = await replace(empty, shared.revision);
  expect(await save(proposed)).toEqual(conflict);
  expect(await save(proposed, first.revision)).toEqual(conflict);
  expect(await loadHouseholdSkus(db, owner)).toEqual(removed);
});

test("only reviewed private data with unique aliases, links and SKUs and exact package amounts can replace a snapshot", async () => {
  const { db, owner, other, proposed, link, correction, save, replace } = await setup();
  const initial = await replace(proposed);
  const current = initial.snapshot.overrides[0]!;
  const valid = edit(proposed, initial.revision);
  for (const patch of [
    { reviewed: false },
    { reviewed: "true" },
    { reviewed: undefined },
    { expected: undefined },
    { expected: "bad" },
    { attribution },
  ]) {
    expect(await saveHouseholdSkus(db, owner, registry, { ...valid, ...patch })).toEqual(invalid);
  }
  for (const patch of [
    { links: [link, link] },
    { links: [{ ...link, householdId: other }] },
    { overrides: [{ ...correction, householdId: other }] },
    { overrides: [correction, { ...correction, barcodes: ["Box-A"] }] },
    { overrides: [current, { ...current, barcodes: ["Other"] }] },
    { overrides: [{ ...correction, attribution }] },
    { links: [{ ...link, barcode: "001" }] },
    { source: "external" },
  ])
    expect(await save({ ...proposed, ...patch }, initial.revision)).toEqual(invalid);
  for (const barcodes of [[], ["a", "a"], [" 001"], ["x\0"], ["\ud800"], [1]]) {
    expect(await save({ links: [], overrides: [{ ...correction, barcodes }] }, initial.revision)).toEqual(invalid);
  }
  for (const quantity of [1, "0 g", "2/4 g", "0.25 L", "1-2 g", "~2 g", "3 s", "2 g + 1 g"]) {
    expect(await save({ links: [], overrides: [{ ...correction, quantity }] }, initial.revision)).toEqual(invalid);
  }
  expect(await loadHouseholdSkus(db, owner)).toEqual(initial);
});

test("both sides of a reviewed link must exist, and a missing local Product keeps shadowing shared hits", async () => {
  const { db, home, owner, link, correction, proposed, save, replace } = await setup();
  const missing = { ok: false, reason: "missing-product" };
  for (const patch of [
    { links: [{ ...link, product: rice }] },
    { links: [{ ...link, sharedProduct: oats }] },
    { overrides: [{ ...correction, product: rice }] },
  ])
    expect(await save({ ...proposed, ...patch })).toEqual(missing);
  expect(await saveHouseholdSkus(db, owner, buildSkuRegistry([]), edit(proposed))).toEqual(missing);
  const saved = await replace(proposed);
  await withNamespace(db, home, (tx) => tx.delete(products).where(eq(products.id, rolled)));
  expect(await save(saved.snapshot, saved.revision)).toEqual(missing);
  expect((await lookupHouseholdSku(db, owner, registry, scan))!.result).toEqual({ status: "stale", attribution });
  expect(await loadHouseholdSkus(db, owner)).toEqual(saved);
  await replace({ links: [link], overrides: [] }, saved.revision);
  expect((await lookupHouseholdSku(db, owner, registry, scan))!.result).toMatchObject({
    status: "review",
    candidates: [{ scope: "shared" }],
  });
});

test("concurrent first saves and later replacements each have one winner and one conflict", async () => {
  const { db, owner, cook, correction, save } = await setup();
  let expected: string | null = null;
  for (const quantity of ["2 {scoop}", "1/2 L"]) {
    const first = { links: [], overrides: [{ ...correction, quantity }] };
    const second = { links: [], overrides: [{ ...correction, quantity: "6" }] };
    const results = await Promise.all([save(first, expected, owner), save(second, expected, cook)]);
    expect(results.filter((row) => !row?.ok)).toEqual([conflict]);
    const saved = (await loadHouseholdSkus(db, owner))!;
    expect(saved.snapshot.overrides[0]!.quantity).toBe(results[0]?.ok ? quantity : "6");
    expect(results).toContainEqual({ ok: true, ...saved });
    expect(saved.revision).not.toBe(expected);
    expected = saved.revision;
  }
});

test("confirmation, the exact scan and the reviewed correction are fixed when submitted", async () => {
  const { db, owner, proposed, replace, review } = await setup();
  const attempt = replace(proposed);
  proposed.overrides[0]!.quantity = "42 g";
  const saved = await attempt;
  expect(saved.snapshot.overrides[0]!.quantity).toBe("17/13 g");
  const input = { ...scan };
  const decision = await review();
  const confirmation = lookupHouseholdSku(db, owner, registry, input, decision);
  input.barcode = "1";
  decision.choice.sku = "different";
  expect((await confirmation)!.result).toMatchObject({ status: "confirmed", scan, pack: { quantity: "17/13 g" } });
});

test("members use only their own corrections, and nested calls restore the outer household", async () => {
  const { db, home, other, owner, cook, neighbor, proposed, correction, replace, save } = await setup();
  const saved = await replace(proposed);
  const theirs = { links: [], overrides: [{ ...correction, householdId: other, product: oats, quantity: "7 g" }] };
  expect(await save(theirs, saved.revision, neighbor)).toEqual(conflict);
  expect(await save(theirs, null, neighbor)).toMatchObject({ ok: true });
  await db.delete(member).where(eq(member.userId, cook.userId));
  for (const actor of [
    cook,
    { ...owner, householdId: other },
    { ...neighbor, householdId: home },
    { ...neighbor, householdId: "bad" },
  ]) {
    expect(await loadHouseholdSkus(db, actor)).toBeUndefined();
    expect(await lookupHouseholdSku(db, actor, registry, scan)).toBeUndefined();
    expect(await save(empty, saved.revision, actor)).toBeUndefined();
  }
  await withNamespace(db, other, async (tx) => {
    const visible = () => tx.select({ id: householdSkus.namespaceId }).from(householdSkus);
    expect(await loadHouseholdSkus(tx, owner)).toEqual(saved);
    expect(await visible()).toEqual([{ id: other }]);
    expect(await loadHouseholdSkus(tx, cook)).toBeUndefined();
    expect(await visible()).toEqual([{ id: other }]);
    expect((await lookupHouseholdSku(tx, owner, registry, scan))!.result).toMatchObject({
      candidates: [{ quantity: "17/13 g" }],
    });
    expect(await visible()).toEqual([{ id: other }]);
    expect(await saveHouseholdSkus(tx, owner, registry, edit(empty, saved.revision))).toMatchObject({ ok: true });
    expect(await visible()).toEqual([{ id: other }]);
  });
  expect((await lookupHouseholdSku(db, neighbor, registry, scan))!.result).toMatchObject({
    candidates: [{ quantity: "7 g" }],
  });
});

test("forced tenant policies protect even unfiltered queries, and clearing cannot reset a household to first use", async () => {
  const { db, home, other, migrator, proposed, replace } = await setup();
  const saved = await replace(proposed);
  expect(await db.select().from(householdSkus)).toEqual([]);
  expect((await migrator.query("select * from household_skus")).rows).toEqual([]);
  expect(await withNamespace(db, other, (tx) => tx.select().from(householdSkus))).toEqual([]);
  const denied = { cause: { code: "42501" } };
  await expect(
    withNamespace(db, home, (tx) => tx.insert(householdSkus).values({ namespaceId: other, snapshot: empty })),
  ).rejects.toMatchObject(denied);
  await expect(
    withNamespace(db, home, (tx) => tx.update(householdSkus).set({ namespaceId: other })),
  ).rejects.toMatchObject(denied);
  await expect(withNamespace(db, home, (tx) => tx.delete(householdSkus))).rejects.toMatchObject(denied);
  expect(await withNamespace(db, home, (tx) => tx.select().from(householdSkus))).toEqual([
    { namespaceId: home, ...saved },
  ]);
});

test("a membership move while access waits cancels load, review and save in the old household", async () => {
  const { db, app, owner, cook, neighbor, other, proposed, replace, save } = await setup();
  const saved = await replace(proposed);
  const pending = await db.transaction(async (tx) => {
    await tx.update(member).set({ householdId: other }).where(eq(member.userId, cook.userId));
    const requests = [
      loadHouseholdSkus(db, cook),
      lookupHouseholdSku(db, cook, registry, scan),
      save(empty, saved.revision),
    ];
    const blocked = async () =>
      (
        await app.query(
          "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        )
      ).rowCount;
    await expect.poll(blocked, { timeout: 5000 }).toBe(3);
    return requests;
  });
  expect(await Promise.all(pending)).toEqual([undefined, undefined, undefined]);
  expect(await loadHouseholdSkus(db, owner)).toEqual(saved);
  expect(await loadHouseholdSkus(db, neighbor)).toEqual({ revision: null, snapshot: empty });
});

test("invalid stored corrections fail closed before a shared match or private data can be returned", async () => {
  const { db, home, other, owner, link, correction } = await setup();
  const snapshot = { links: [link], overrides: [{ ...correction, householdId: other, sku: "foreign" }] };
  await withNamespace(db, home, (tx) => tx.insert(householdSkus).values({ namespaceId: home, snapshot }));
  await expect(loadHouseholdSkus(db, owner)).rejects.toThrow("Invalid stored household SKU snapshot");
  await expect(lookupHouseholdSku(db, owner, registry, scan)).rejects.toThrow("Invalid stored household SKU snapshot");
});
