import { schema } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { sync, withHouseholdSync } from "@honestonions/household-sync";
import { eq } from "drizzle-orm";
import { beforeAll, expect, test } from "vitest";
import { groceryHouseholds } from "./grocery-fixture.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

interface Balance {
  id: string;
  product: string;
  qty: string | null;
  revision: number;
}

const path = (household: string) => "/household/pantry?household=" + household;

async function setup() {
  const database = await server.freshDatabase();
  const grocery = await groceryHouseholds(database);
  const { mine, send, addRecipe } = grocery;
  await addRecipe("pie-dough");
  const load = async (session?: string) => {
    const res = await send("GET", path(mine.id), undefined, session);
    expect(res.status).toBe(200);
    return ((await res.json()) as { stock: Balance[] }).stock;
  };
  const save = (stock: unknown[], session?: string) => send("PATCH", path(mine.id), { stock }, session);
  const butter = (await load()).find((entry) => entry.product === "p-s5n6zst43dr");
  if (!butter) throw new Error("no butter");
  return { ...grocery, database, butter, load, save };
}

test("household members explicitly share exact balances without consuming them or changing grocery sync", async () => {
  const { load, save, send, mine, signUp, items, butter } = await setup();
  const cook = await signUp("cook", mine.id);
  const original = await items();
  expect(await (await send("GET", "/grocery")).json()).toEqual({ household: mine.id, items: original });
  const pull = async (cursor: number) =>
    (await send("POST", "/grocery/sync", { ...mine.scope, cursor, ops: [] })).json() as Promise<{ cursor: number }>;
  const before = await pull(0);
  expect(butter.qty).toBeNull();
  const qty = "1/3 {stick} + 2/3 {stick}";
  const response = await save([{ ...butter, qty }]);
  expect(response.status).toBe(200);
  const saved = (await load(cook.session)).find((entry) => entry.id === butter.id);
  expect(saved).toEqual({ ...butter, qty, revision: before.cursor + 1 });
  expect(await response.json()).toEqual({ stock: [saved] });
  expect(await pull(before.cursor)).toEqual({ cursor: before.cursor, rows: [] });
  expect(await items()).toEqual(original);
  const preview = await send("POST", "/grocery/preview", { stock: [{ id: butter.id, qty }] });
  expect(await preview.json()).toMatchObject({ items: [{ used: ["1 stick"] }] });
  expect(await load()).toContainEqual(saved);
  expect((await save([{ ...saved, qty: "0 g" }], cook.session)).status).toBe(200);
  expect(await load()).toContainEqual(expect.objectContaining({ id: butter.id, qty: "0 g" }));
});

test("two first saves race safely, and only a later edit to the same Product conflicts", async () => {
  const { load, save, butter, db, mine, signUp } = await setup();
  const cook = await signUp("cook", mine.id);
  const other = (await load()).find((item) => item.id !== butter.id)!;
  const responses = await Promise.all([
    save([{ ...butter, qty: "1 g" }]),
    save([{ ...butter, qty: "2 g" }], cook.session),
  ]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  const winner = (await load()).find((item) => item.id === butter.id)!;
  expect(winner.qty).toBe(responses[0].ok ? "1 g" : "2 g");
  const read = () => sync(db, mine.id, { cursor: 0, ops: [] });
  const before = await read();
  expect(before.rows.filter(({ kind }) => kind === "pantry")).toHaveLength(1);
  // A stale last edit must also refuse an otherwise valid first edit.
  const stale = await save([
    { ...other, qty: "45 g" },
    { ...butter, qty: "4 g" },
  ]);
  expect(stale.status).toBe(409);
  expect(await read()).toEqual(before);
  expect((await save([{ ...other, qty: "45 g" }])).status).toBe(200);
  expect((await save([{ ...winner, qty: "17/13 g" }])).status).toBe(200);
  expect((await save([{ ...winner, qty: "1 g" }])).status).toBe(409);
  expect(await load()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: other.id, qty: "45 g" }),
      expect.objectContaining({ id: winner.id, qty: "17/13 g" }),
    ]),
  );
});

test("a grocery edit invalidates the loaded revision, and a replacement needs a fresh explicit load", async () => {
  const { butter, load, save, send, addRecipe, items } = await setup();
  expect((await save([{ ...butter, qty: "4 {stick}" }])).status).toBe(200);
  const current = (await load()).find((item) => item.id === butter.id)!;
  const edit = { ...current, qty: "2 {stick}" };
  await addRecipe("pie-dough");
  expect((await save([edit])).status).toBe(409);
  expect((await send("PATCH", "/grocery/" + butter.id, { checked: true })).status).toBe(204);
  expect((await save([edit])).status).toBe(404);
  expect((await load()).some(({ product }) => product === butter.product)).toBe(false);
  expect((await send("POST", "/grocery/clear-checked")).status).toBe(204);
  await addRecipe("pie-dough");
  const replacement = (await items()).find(({ product }) => product === butter.product)!;
  expect(replacement.id).not.toBe(butter.id);
  // The dough needs 5/2 sticks, bought whole, even though four were saved.
  expect(replacement.totals).toEqual(["3 sticks (need 2½)"]);
  expect((await save([edit])).status).toBe(404);
  expect((await save([{ ...edit, id: replacement.id }])).status).toBe(409);
  expect(await load()).toContainEqual(expect.objectContaining({ id: replacement.id, qty: "4 {stick}" }));
});

test("requires exact, bounded, unique balances bound to server Products on live recipe items", async () => {
  const { butter, load, save, addText, db, mine } = await setup();
  const manual = await addText("Butter");
  const read = () => sync(db, mine.id, { cursor: 0, ops: [] });
  const before = await read();
  const other = (await load()).find((item) => item.id !== butter.id)!;
  const edit = { ...butter, qty: "1 g" };
  for (const qty of [null, "", 1, "0.5 g", "4/6 g", "1-2 g", "~1 g", ">=2 g", "2 Cel", "1".repeat(257)]) {
    expect((await save([{ ...edit, qty }])).status).toBe(422);
  }
  for (const patch of [{ revision: -1 }, { revision: undefined }, { product: "bad" }, { deleted: true }]) {
    expect((await save([{ ...edit, ...patch }])).status).toBe(422);
  }
  expect((await save([])).status).toBe(422);
  expect((await save([edit, { ...edit, id: edit.id.toUpperCase(), product: other.product }])).status).toBe(422);
  expect((await save([edit, { ...edit, id: other.id }])).status).toBe(422);
  expect((await save([{ ...edit, product: other.product }])).status).toBe(404);
  expect((await save([{ ...edit, id: manual }])).status).toBe(404);
  expect((await load()).some(({ id }) => id === manual)).toBe(false);
  expect(await read()).toEqual(before);
});

test("an old household cannot be loaded, previewed or edited from another household", async () => {
  const { mine, theirs, butter, send, save } = await setup();
  const edit = { ...butter, qty: "917 g" };
  expect((await save([edit])).status).toBe(200);
  for (const [session, status] of [
    ["", 401],
    [theirs.session, 404],
  ] as const) {
    const response = await send("GET", path(mine.id), undefined, session);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain(edit.qty);
    expect((await save([edit], session)).status).toBe(status);
  }
  const old = { household: theirs.id, stock: [{ id: butter.id, qty: edit.qty }] };
  expect((await send("POST", "/grocery/preview", old)).status).toBe(404);
  expect((await send("GET", path(theirs.id))).status).toBe(404);
  expect(await (await send("GET", path(theirs.id), undefined, theirs.session)).json()).toEqual({ stock: [] });
  expect((await send("PATCH", path(theirs.id), { stock: [edit] }, theirs.session)).status).toBe(404);
});

test("a move while load and save await the clock cancels both in the original household", async () => {
  const { mine, theirs, butter, send, db, database, save } = await setup();
  const read = () => sync(db, mine.id, { cursor: 0, ops: [] });
  const before = await read();
  const pending = await withHouseholdSync(db, mine.id, async (tx) => {
    const requests = { read: send("GET", path(mine.id)), write: save([{ ...butter, qty: "1 g" }]) };
    const blocked = async () =>
      (
        await database.app.query(
          "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        )
      ).rowCount;
    await expect.poll(blocked, { timeout: 5000 }).toBe(2);
    await tx.update(schema.member).set({ householdId: theirs.id }).where(eq(schema.member.userId, mine.scope.account));
    return requests;
  });
  expect((await pending.read).status).toBe(404);
  expect((await pending.write).status).toBe(404);
  expect(await read()).toEqual(before);
  expect(await sync(db, theirs.id, { cursor: 0, ops: [] })).toEqual({ cursor: 0, rows: [] });
});

test("a bound pantry edit requires the same shopper and session as the package review", async () => {
  const { mine, signUp, send, app, butter, load } = await setup();
  const cook = await signUp("cook", mine.id);
  const login = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { Origin: "http://localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ email: "mine@example.com", password: "correct horse battery" }),
  });
  expect(login.status).toBe(200);
  const nextSession = login.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
  const packages = await send("GET", "/household/skus");
  expect(packages.status).toBe(200);
  const { binding } = (await packages.json()) as { binding: string };
  const read = await send("GET", path(mine.id) + "&session=true");
  expect(read.status).toBe(200);
  expect(read.headers.get("cache-control")).toContain("no-store");
  expect(await read.json()).toEqual({
    stock: await load(),
    session: { binding, householdId: mine.id, accountId: mine.scope.account },
  });
  const edit = { binding, stock: [{ ...butter, qty: "1/2 kg" }] };
  for (const session of [cook.session, nextSession]) {
    const denied = await send("PATCH", path(mine.id), edit, session);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(binding);
  }
  expect(await load()).toContainEqual(butter);
  expect((await send("PATCH", path(mine.id), edit)).status).toBe(200);
  expect((await send("PATCH", path(mine.id), edit)).status).toBe(409);
  expect(await load()).toContainEqual(expect.objectContaining({ id: butter.id, qty: "1/2 kg" }));
});

test("signing out while the household clock is locked cancels the pantry read and bound save", async () => {
  const { mine, send, butter, db, database, app } = await setup();
  const read = () => sync(db, mine.id, { cursor: 0, ops: [] });
  const before = await read();
  const { binding } = (await (await send("GET", "/household/skus")).json()) as { binding: string };
  const pending = await withHouseholdSync(db, mine.id, async () => {
    const requests = {
      load: send("GET", path(mine.id) + "&session=true"),
      save: send("PATCH", path(mine.id), { binding, stock: [{ ...butter, qty: "1 g" }] }),
    };
    const waiting = async () =>
      (
        await database.app.query(
          "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        )
      ).rowCount;
    await expect.poll(waiting, { timeout: 5000 }).toBe(2);
    const signOut = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { Cookie: mine.session, Origin: "http://localhost", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(signOut.status).toBe(200);
    return requests;
  });
  expect((await pending.load).status).toBe(404);
  expect((await pending.save).status).toBe(403);
  expect(await read()).toEqual(before);
});
