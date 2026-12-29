import { randomUUID } from "node:crypto";
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { sync } from "@honestonions/household-sync";
import { localReferenceId, privateProductId } from "@honestonions/recipe-schema";
import { eq } from "drizzle-orm";
import { beforeAll, expect, test, vi } from "vitest";
import { createApp, MAX_BODY_BYTES } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { readSharedSkus, sharedSkuRegistry } from "../src/shared-sku-registry.ts";
import { buildSkuRegistry, type BarcodeResult, type HouseholdSkus } from "../src/sku-registry.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

const origin = "http://localhost";
const path = "/api/v1/household/skus";
const oats = privateProductId("oats");
const rolled = privateProductId("rolled");
const rice = privateProductId("rice");
const shared = localReferenceId("p", "oats");
const empty = { links: [], overrides: [] };
const attribution = { source: "Synthetic", link: "https://catalog.example.invalid/credit" };
const sharedPackage = { product: shared, sku: "small", quantity: "100 g", barcodes: ["001"] };
const registry = (quantity = "1/2 kg") =>
  buildSkuRegistry([sharedPackage, { ...sharedPackage, sku: "large", quantity }], {
    ...attribution,
    links: [{ sku: "small", barcode: "001" }],
  });

interface Saved {
  revision: string;
  snapshot: HouseholdSkus;
}
interface View {
  accountId: string;
  householdId: string;
  binding: string;
  revision: string | null;
  snapshot: HouseholdSkus;
}
type Review = Extract<BarcodeResult, { candidates: unknown }> & { scanBinding: string };
const edit = ({ binding, revision }: View, snapshot: unknown) => ({
  binding,
  expected: revision,
  reviewed: true,
  snapshot,
});
const input = ({ binding }: View, barcode = "001") => ({ binding, barcode, requestedProduct: oats });
async function ok<T>(response: Promise<Response>) {
  const res = await response;
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

async function setup(skuRegistry?: typeof registry) {
  const { db, app: pool } = await server.freshDatabase();
  const auth = createAuth({ db, secret: "test-secret-that-is-at-least-32-characters", baseURL: origin });
  const app = createApp({ logger: { error: () => undefined }, auth, db, ...(skuRegistry && { skuRegistry }) });
  const home = await createHousehold(db, "Home");
  const products = [
    { id: oats, slug: "oats", name: "Oats" },
    { id: rolled, slug: "rolled", name: "Rolled oats", is_a: [oats] },
    { id: rice, slug: "rice", name: "Rice" },
  ];
  await withNamespace(db, home, (tx) =>
    tx.insert(schema.products).values(products.map((body) => ({ namespaceId: home, id: body.id, body }))),
  );

  const call = async (cookie: string, url = path, method = "GET", body?: unknown) => {
    const res = await app.request(url, {
      method,
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (url.startsWith(path)) expect(res.headers.get("cache-control")).toContain("no-store");
    return res;
  };
  const signIn = async (name: string, invite?: string) => {
    const res = await call("", invite ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", "POST", {
      name,
      email: name + "@example.com",
      password: "only for these test households",
      invite,
    });
    expect(res.status).toBe(200);
    return res.headers
      .getSetCookie()
      .map((part) => part.split(";")[0])
      .join("; ");
  };
  const join = async (name: string, householdId = home) =>
    signIn(name, await createInvite(db, { expiresAt: new Date(Date.now() + 3_600_000), householdId }));
  const member = await join("alex");
  const read = (cookie = member) => ok<View>(call(cookie));
  const save = (body: unknown, cookie = member) => call(cookie, path, "PUT", body);
  const lookup = (body: unknown, cookie = member) => call(cookie, path + "/lookup", "POST", body);
  const confirm = (body: unknown, cookie = member) => call(cookie, path + "/confirm", "POST", body);
  // Let normal HTTP authentication finish before changing the state the requests depend on.
  const whileWaiting = (send: () => Promise<Response>[], change: () => void | Promise<void>) =>
    withNamespace(db, home, async (tx) => {
      await tx.select().from(schema.household).where(eq(schema.household.namespaceId, home)).for("update");
      const requests = send();
      const waiting = async () =>
        (
          await pool.query(
            "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
          )
        ).rowCount;
      await expect.poll(waiting, { timeout: 5000 }).toBe(requests.length);
      await change();
      return requests;
    });
  const review = async (view: View, index = 0) => {
    const { revision: expected, result } = await ok<{ revision: string; result: Review }>(lookup(input(view)));
    expect(result.status).toMatch(/^(review|ambiguous)$/);
    const { scan, scanBinding, revision } = result;
    const { scope, sku } = result.candidates[index]!;
    return { result, action: { expected, scan, scanBinding, choice: { confirmed: true, scope, sku, revision } } };
  };
  const correction = { householdId: home, product: rolled, quantity: "17/13 g", barcodes: ["001", "Box-A"] };
  const proposed = { links: [], overrides: [correction] };
  const link = { householdId: home, sharedProduct: shared, product: oats };
  return {
    db,
    whileWaiting,
    home,
    member,
    call,
    signIn,
    join,
    read,
    save,
    lookup,
    confirm,
    review,
    correction,
    proposed,
    link,
  };
}

test("by default the routes use the reviewed repository snapshot for private links, lookup and confirmation", async () => {
  // Exercise the startup dependency with a synthetic package, independent of the current file's contents.
  const { registry } = readSharedSkus(JSON.stringify({ packages: [sharedPackage], retired: [] }));
  vi.spyOn(sharedSkuRegistry, "hasProduct").mockImplementation(registry.hasProduct);
  vi.spyOn(sharedSkuRegistry, "lookup").mockImplementation(registry.lookup);
  try {
    const { read, save, lookup, confirm, review, link } = await setup();
    const view = await read();
    expect(await ok(lookup(input(view)))).toEqual({ revision: null, result: { status: "needs-mapping" } });
    await ok(save(edit(view, { links: [link], overrides: [] })));
    const { action } = await review(view);
    expect(await ok(confirm(action))).toMatchObject({
      status: "confirmed",
      pack: { scope: "shared", sharedProduct: shared, product: oats, sku: "small", quantity: "100 g" },
    });
  } finally {
    vi.restoreAllMocks();
  }
});

test("with no shared packages a household can review a private correction and confirm its exact Product without writing stock", async () => {
  const { db, home, read, save, lookup, confirm, review, proposed, link } = await setup(() => buildSkuRegistry([]));
  const stock = await sync(db, home, {
    cursor: 0,
    ops: [
      { type: "put", kind: "pantry", rowId: randomUUID(), opId: randomUUID(), fields: { product: rolled, qty: "7 g" } },
    ],
  });
  const view = await read();
  expect(view).toEqual({
    accountId: expect.any(String),
    householdId: home,
    binding: expect.any(String),
    revision: null,
    snapshot: empty,
  });
  expect(await ok(lookup(input(view)))).toEqual({ revision: null, result: { status: "unknown" } });
  expect((await save(edit(view, { ...proposed, links: [link] }))).status).toBe(422);
  const saved = await ok<Saved>(save(edit(view, proposed)));
  const sku = saved.snapshot.overrides[0]!.sku;
  const candidate = { scope: "household", sku, product: rolled, quantity: "17/13 g" };
  expect(await ok(lookup(input(view, "box-a")))).toEqual({ revision: saved.revision, result: { status: "unknown" } });
  expect(await ok(lookup({ ...input(view), requestedProduct: rice }))).toEqual({
    revision: saved.revision,
    result: { status: "wrong-product" },
  });
  const { action, result } = await review(view);
  expect(result).toMatchObject({
    status: "review",
    scan: { barcode: "001", requestedProduct: oats },
    candidates: [candidate],
  });
  expect(result).not.toHaveProperty("pack");
  const next = (await review(view)).action;
  expect(next.scan.scanId).not.toBe(action.scan.scanId);
  expect(next.scanBinding).not.toBe(action.scanBinding);
  for (const patch of [
    { scan: next.scan },
    { scan: { ...action.scan, barcode: "Box-A" } },
    { scan: { ...action.scan, requestedProduct: rolled } },
    { scanBinding: next.scanBinding },
    { choice: next.choice },
    { choice: { ...action.choice, scope: "shared" } },
    { choice: { ...action.choice, sku: "another" } },
  ])
    expect((await confirm({ ...action, ...patch })).status).toBe(409);
  for (const current of [action, next]) {
    expect(await ok(confirm(current))).toEqual({
      status: "confirmed",
      householdId: home,
      scan: current.scan,
      pack: candidate,
    });
  }
  expect(await read()).toEqual({ ...view, ...saved });
  expect(await sync(db, home, { cursor: 0, ops: [] })).toEqual(stock);
});

test("ambiguous scans require a reviewed link and a current package, attribution, private revision and household Product", async () => {
  let current = registry();
  const { db, home, read, lookup, save, review, confirm, link, whileWaiting } = await setup(() => current);
  const view = await read();
  expect(await ok(lookup(input(view)))).toEqual({ revision: null, result: { status: "needs-mapping", attribution } });
  const saved = await ok<Saved>(save(edit(view, { links: [link], overrides: [] })));
  const { result, action } = await review(view, 1);
  expect(result).toMatchObject({ status: "ambiguous", candidates: [{ sku: "large" }, { sku: "small" }], attribution });
  expect(await ok(confirm(action))).toEqual({
    status: "confirmed",
    householdId: home,
    scan: action.scan,
    attribution,
    pack: { scope: "shared", sharedProduct: shared, product: oats, sku: "small", quantity: "100 g" },
  });
  const pending = await whileWaiting(
    () => [confirm(action), lookup(input(view))],
    () => {
      current = registry("501 g"); // Even the other displayed package matters.
    },
  );
  expect((await pending[0]!).status).toBe(409);
  expect(await ok(pending[1]!)).toMatchObject({
    result: { candidates: [{ quantity: "501 g" }, { quantity: "100 g" }] },
  });
  current = buildSkuRegistry([sharedPackage, { ...sharedPackage, sku: "large", quantity: "1/2 kg" }]);
  expect((await confirm(action)).status).toBe(409);
  current = registry();
  const changed = await ok<Saved>(save(edit({ ...view, ...saved }, saved.snapshot)));
  expect((await confirm(action)).status).toBe(409);
  expect((await confirm({ ...action, expected: changed.revision })).status).toBe(409);
  const latest = (await review(view)).action;
  await withNamespace(db, home, (tx) => tx.delete(schema.products).where(eq(schema.products.id, oats)));
  expect((await confirm(latest)).status).toBe(409);
  expect(await ok(lookup(input(view)))).toEqual({
    revision: changed.revision,
    result: { status: "stale", attribution },
  });
});

test("a stale edit cannot replace the winner or reset a cleared snapshot", async () => {
  const { read, save, proposed, join } = await setup();
  const other = await join("sam");
  const mine = await read();
  const theirs = await read(other);
  const writes = await Promise.all([save(edit(mine, proposed)), save(edit(theirs, proposed), other)]);
  expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
  const current = await read();
  const saved = current.snapshot.overrides[0]!;
  expect((await save(edit(current, { ...empty, overrides: [{ ...saved, quantity: "200 g" }] }))).status).toBe(422);
  const cleared = await ok<Saved>(save(edit(current, empty)));
  expect(cleared.revision).not.toBe(current.revision);
  for (const view of [mine, current]) expect((await save(edit(view, proposed))).status).toBe(409);
  expect(await read(other)).toEqual({ ...theirs, ...cleared });
});

test("a first save must leave room to send every assigned SKU and the new revision back", async () => {
  const { read, save, correction } = await setup();
  const view = await read();
  const overrides = Array.from({ length: 256 }, (_, i) => ({
    ...correction,
    quantity: "1/2 g",
    barcodes: Array.from({ length: 16 }, (_, j) => String(i * 16 + j).padEnd(245, "X")),
  }));
  const body = edit(view, { links: [], overrides });
  expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(MAX_BODY_BYTES);
  const res = await save(body);
  expect(res.status).toBe(413);
  expect(await res.json()).toMatchObject({ type: "https://honestonions.org/problems/payload-too-large" });
  expect(await read()).toEqual(view);
});

test("the full next edit fits exactly 1 MiB of UTF-8 including JSON escapes and newly assigned IDs", async () => {
  const { read, save, correction } = await setup();
  const view = await read();
  const bytes = (body: unknown) => Buffer.byteLength(JSON.stringify(body));
  const overrides = Array.from({ length: 256 }, (_, i) => ({
    ...correction,
    barcodes: Array.from({ length: 16 }, (_, j) => `${i}:${j}:豆\n\u0001"\\X`),
  }));
  // Fill the remaining bytes with single-byte characters, leaving the last alias short.
  const rows = overrides.map((row) => ({ ...row, sku: randomUUID() }));
  let remaining = MAX_BODY_BYTES - bytes(edit({ ...view, revision: randomUUID() }, { links: [], overrides: rows }));
  for (const { barcodes } of overrides) {
    for (const [i, code] of barcodes.entries()) {
      const count = Math.min(remaining, 256 - code.length);
      barcodes[i] = code + "x".repeat(count);
      remaining -= count;
    }
  }
  const last = overrides.at(-1)!;
  const alias = last.barcodes[0]!;
  const body = edit(view, { links: [], overrides });
  last.barcodes[0] = alias + "x";
  expect(bytes(body)).toBeLessThan(MAX_BODY_BYTES);
  expect((await save(body)).status).toBe(413);
  expect(await read()).toEqual(view);

  last.barcodes[0] = alias;
  const first = await ok<Saved>(save(body));
  const current = await read();
  expect(current).toEqual({ ...view, ...first });
  expect(current.snapshot.overrides.at(-1)!.barcodes[0]).toBe(alias);

  // Replace just one package. Its missing ID will put the next full edit one byte over.
  last.barcodes[0] = alias + "x";
  const replacement = edit(current, { links: [], overrides: [...current.snapshot.overrides.slice(0, -1), last] });
  expect(bytes(replacement)).toBeLessThan(MAX_BODY_BYTES);
  expect((await save(replacement)).status).toBe(413);
  expect(await read()).toEqual(current);

  current.snapshot.overrides.at(-1)!.barcodes[0] = alias.slice(0, -1) + "Y";
  const revised = edit(current, current.snapshot);
  expect(bytes(revised)).toBe(MAX_BODY_BYTES);
  const saved = await ok<Saved>(save(revised));
  expect(saved.revision).not.toBe(current.revision);
  expect(saved.snapshot).toEqual(current.snapshot);
});

test("strict bounded inputs reject forged identities, aliases, quantities and choices without reflecting private text", async () => {
  const { read, save, lookup, confirm, review, proposed, correction } = await setup();
  const view = await read();
  const change = edit(view, proposed);
  for (const patch of [
    { accountId: view.accountId },
    { actor: {} },
    { reviewed: "true" },
    { reviewed: false },
    { expected: undefined },
    { binding: undefined },
    { snapshot: { ...empty, links: Array(257).fill(null) } },
  ])
    expect((await save({ ...change, ...patch })).status).toBe(422);
  for (const patch of [
    { householdId: randomUUID() },
    { barcodes: Array.from({ length: 17 }, (_, i) => String(i)) },
    { barcodes: ["a\0b"] },
    { barcodes: ["\ud800"] },
    { quantity: "0 g" },
    { sku: "unassigned" },
    { attribution },
    { product: privateProductId("missing") },
  ])
    expect((await save(edit(view, { ...empty, overrides: [{ ...correction, ...patch }] }))).status).toBe(422);
  expect((await save(edit(view, { ...empty, overrides: [correction, correction] }))).status).toBe(422);
  const tooMany = await save(edit(view, { ...empty, overrides: Array(257).fill(null) }));
  expect(await tooMany.json()).toMatchObject({ errors: [{ pointer: "/body/snapshot/overrides", code: "too_big" }] });
  for (const patch of [
    { scanId: randomUUID() },
    { accountId: view.accountId },
    { barcode: 1 },
    { barcode: " private" },
    { barcode: "private".repeat(40) },
    { barcode: "private\0" },
    { requestedProduct: "private" },
  ]) {
    const res = await lookup({ ...input(view), ...patch });
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain("private");
  }
  expect((await lookup(input(view, "x".repeat(MAX_BODY_BYTES)))).status).toBe(413);
  expect(await read()).toEqual(view);
  await ok(save(change));
  const { action } = await review(view);
  for (const patch of [
    { scanBinding: undefined },
    { expected: undefined },
    { userId: view.accountId },
    { pack: {} },
    { choice: { ...action.choice, confirmed: false } },
    { choice: { ...action.choice, confirmed: "true" } },
    { choice: { ...action.choice, revision: undefined } },
  ])
    expect((await confirm({ ...action, ...patch })).status).toBe(422);
});

test("a scan or edit cannot follow a session, account or household switch", async () => {
  const { db, member, read, join, signIn, save, lookup, review, confirm, proposed, call } = await setup();
  const original = await read();
  const next = await createHousehold(db, "Next");
  const neighbor = await join("pat", next);
  const other = await join("sam");
  const login = await signIn("alex");
  const editFirst = edit(original, proposed);
  const requests = (cookie: string) => [save(editFirst, cookie), lookup(input(original), cookie)];
  for (const cookie of [neighbor, other, login]) {
    expect((await read(cookie)).binding).not.toBe(original.binding);
    for (const res of await Promise.all(requests(cookie))) expect(res.status).toBe(409);
  }
  await ok(save(editFirst));
  const { action } = await review(original);
  for (const cookie of [neighbor, other, login]) expect((await confirm(action, cookie)).status).toBe(409);
  expect((await read(neighbor)).snapshot).toEqual(empty);
  for (const res of await Promise.all([call(""), ...requests(""), confirm(action, "")])) expect(res.status).toBe(401);
  await db.update(schema.member).set({ householdId: next }).where(eq(schema.member.userId, original.accountId));
  for (const res of await Promise.all([...requests(member), confirm(action)])) expect(res.status).toBe(409);
  expect((await read()).snapshot).toEqual(empty);
  await db.delete(schema.member).where(eq(schema.member.userId, original.accountId));
  for (const res of await Promise.all([call(member), ...requests(member), confirm(action)]))
    expect(res.status).toBe(404);
});

test("signing out while requests wait for the household cancels the pending read, replacement, lookup and confirmation", async () => {
  const { whileWaiting, member, call, read, save, lookup, review, confirm, proposed, signIn } = await setup();
  const original = await read();
  await ok(save(edit(original, proposed)));
  const view = await read();
  const { action } = await review(view);
  const pending = await whileWaiting(
    () => [call(member), save(edit(view, empty)), lookup(input(view)), confirm(action)],
    async () => {
      expect((await call(member, "/api/auth/sign-out", "POST", {})).status).toBe(200);
    },
  );
  for (const res of await Promise.all(pending)) expect(res.status).toBe(404);
  expect((await read(await signIn("alex"))).snapshot).toEqual(view.snapshot);
});
