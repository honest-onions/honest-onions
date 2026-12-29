import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { schema } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { sync, type Fields, type Op } from "@honestonions/household-sync";
import { beforeAll, expect, it, onTestFinished } from "vitest";
import { disposableDevice, FakeServer, fixture } from "../src/fakes.ts";
import { Library, scopeKey, type Scope } from "../src/library.ts";
import { refusePut } from "./grocery-refusal.ts";
import { openDevice } from "./sqlite-driver.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const home = { account: "alex", household: id(1) };
const milk = id(10);
const rice = id(11);
const otherMilk = id(12);

const put = (n: number, fields: Fields, rowId = milk): Op => ({
  type: "put",
  kind: "grocery",
  rowId,
  opId: id(n),
  fields,
});
const item = (fields: Fields, rowId = milk) => ({ kind: "grocery", rowId, fields, deleted: false });

function handset(saved?: Map<string, string>) {
  const dir = mkdtempSync(join(import.meta.dirname, "../node_modules/.grocery-"));
  const file = join(dir, "device.sqlite");
  let connection = openDevice(file);
  onTestFinished(() => {
    connection.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [key, snapshot] of saved ?? []) connection.device.cache.set(key, snapshot);
  const recipes = new FakeServer();
  function open(scope = home) {
    return new Library(connection.device, scope, recipes.fetch);
  }
  return {
    open,
    get db() {
      return connection.db;
    },
    restart() {
      connection.db.close();
      connection = openDevice(file);
      return open().groceries;
    },
  };
}

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

async function household() {
  const { db } = await server.freshDatabase();
  await db.insert(schema.namespace).values({ id: home.household, kind: "household" });
  return (scope: Scope, request: { cursor: number; ops: readonly Op[] }) => sync(db, scope.household, request);
}

it("replays four offline queues across restarts, including a lost reply, a delete and duplicate adds", async () => {
  const exchange = await household();
  const devices = [handset(), handset(), handset(), handset()] as const;
  const [phone, tablet, third, fourth] = devices;
  const a = phone.open().groceries;
  const b = tablet.open().groceries;
  const c = third.open().groceries;
  const d = fourth.open().groceries;
  a.edit(put(20, { text: "milk", checked: false }));
  a.edit(put(21, { text: "rice" }, rice));
  for (const client of [a, b, c, d]) expect(await client.sync(exchange)).toBe(true);

  a.edit(put(22, { text: "oat milk" }));
  b.edit(put(23, { text: "soy milk" }));
  c.edit(put(24, { checked: true }));
  c.edit({ type: "delete", kind: "grocery", rowId: rice, opId: id(25) });
  d.edit(put(26, { checked: true }, rice));
  d.edit(put(27, { text: "soy milk" }, otherMilk));

  const early = phone.restart();
  expect(early.items).toEqual([item({ text: "oat milk", checked: false }), item({ text: "rice" }, rice)]);
  expect(
    await early.sync(async (scope, request) => {
      await exchange(scope, request);
      throw new Error("Lost reply");
    }),
  ).toBe(false);
  expect(early.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
  for (const device of [tablet, third, fourth]) {
    const client = device.restart();
    expect(await client.sync(exchange)).toBe(true);
    // The tablet's rename survives, as do the third device's tick and deletion.
    expect(client.conflicts).toEqual({ deleted: device === fourth ? 1 : 0, overwritten: new Set() });
  }
  const retry = phone.restart();
  expect(retry.queued).toBe(1);
  expect(await retry.sync(exchange)).toBe(true);
  expect(retry.conflicts).toEqual({ deleted: 0, overwritten: new Set([milk]) });

  const expected = [item({ text: "soy milk", checked: true }), item({ text: "soy milk" }, otherMilk)];
  expect(await exchange(home, { cursor: 0, ops: [] })).toEqual({
    cursor: 7,
    rows: [expected[0], { ...item({}, rice), deleted: true }, expected[1]],
  });
  for (const device of devices) {
    expect(await device.restart().sync(exchange)).toBe(true);
    const offline = device.restart();
    expect(offline.items).toEqual(expected);
    expect(offline.queued).toBe(0);
    expect(offline.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
  }

  // A retained delete marker also wins locally, before the next sync.
  const offline = fourth.restart();
  offline.edit(put(28, { checked: false }, rice));
  expect(offline.items).toEqual(expected);
  expect(await offline.sync(exchange)).toBe(true);
  expect(offline.queued).toBe(0);
  expect(offline.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
});

it("keeps the original operation IDs and cursor when SQLite cannot record a successful push", async () => {
  const exchange = await household();
  const phone = handset();
  const list = phone.open().groceries;
  const add = put(20, { text: "oat milk" });
  phone.db.exec("PRAGMA query_only = ON");
  expect(() => {
    list.edit(add);
  }).toThrow();
  expect(list.items).toEqual([]);
  phone.db.exec("PRAGMA query_only = OFF");
  list.edit(add);

  const push = list.sync(exchange);
  phone.db.exec("PRAGMA query_only = ON");
  expect(await push).toBe(false);
  expect(list.queued).toBe(1);
  const tablet = handset().open().groceries;
  expect(await tablet.sync(exchange)).toBe(true);
  expect(tablet.items).toEqual([item({ text: "oat milk" })]);
  tablet.edit(put(21, { text: "soy milk" }));
  expect(await tablet.sync(exchange)).toBe(true);

  const restarted = phone.restart();
  let retried;
  expect(
    await restarted.sync((scope, request) => {
      retried = request;
      return exchange(scope, request);
    }),
  ).toBe(true);
  expect(retried).toEqual({ cursor: 0, ops: [add] });
  expect(restarted.items).toEqual(tablet.items);
  expect(restarted.queued).toBe(0);
});

it("saves a discarded rename atomically and requires a fresh refusal after restart", async () => {
  const phone = handset();
  const list = phone.open().groceries;
  const pull = () => Promise.resolve({ cursor: 1, rows: [item({ text: "milk" })] });
  expect(await list.sync(pull)).toBe(true);
  const add = put(20, { text: "rice" }, rice);
  list.edit(put(21, { text: "cream" }));
  list.edit(add);
  expect(await list.sync(refusePut(0))).toBe(false);
  const review = list.rejectedRename;
  phone.db.exec("PRAGMA query_only = ON");
  expect(() => review?.discard()).toThrow();
  expect(list.rejectedRename).toBe(review);
  expect(list.queued).toBe(2);
  expect(list.items).toEqual([item({ text: "cream" }), item({ text: "rice" }, rice)]);

  const reopened = phone.restart();
  expect(reopened.queued).toBe(2);
  expect(reopened.rejectedRename).toBeUndefined();
  expect(await reopened.sync(refusePut(0))).toBe(false);
  expect(reopened.rejectedRename?.discard()).toBe(true);
  const saved = phone.restart();
  expect(saved.items).toEqual([item({ text: "milk" }), item({ text: "rice" }, rice)]);
  expect(saved.queued).toBe(1);
  let sent;
  expect(
    await saved.sync((_, request) => {
      sent = request;
      return Promise.resolve({ cursor: 2, rows: [item({ text: "rice" }, rice)] });
    }),
  ).toBe(true);
  expect(sent).toEqual({ cursor: 1, ops: [add] });
});

it("revokes review actions and ignores late refusals on an account change, household switch or sign-out", async () => {
  const phone = handset();
  const reader = phone.open();
  const list = reader.groceries;
  expect(await list.sync(() => Promise.resolve({ cursor: 1, rows: [item({ text: "milk" })] }))).toBe(true);
  list.edit(put(21, { text: "cream" }));
  expect(await list.sync(refusePut(0))).toBe(false);
  const review = list.rejectedRename;
  const other = phone.open({ ...home, account: "Sam" });
  expect(review?.discard()).toBe(false);
  expect(review?.itemNumber).toBeUndefined();
  expect(list.rejectedRename).toBeUndefined();
  expect(other.groceries.rejectedRename).toBeUndefined();

  const resumed = phone.open().groceries;
  const late = resumed.sync(refusePut(0));
  const garden = phone.open({ ...home, household: id(2) });
  expect(await late).toBe(false);
  expect(resumed.rejectedRename).toBeUndefined();
  expect(garden.groceries.rejectedRename).toBeUndefined();
  const final = phone.open();
  expect(await final.groceries.sync(refusePut(0))).toBe(false);
  const action = final.groceries.rejectedRename;
  expect(() => {
    final.logout();
  }).toThrow("Unsent grocery edits");
  expect(action?.discard()).toBe(false);
  expect(final.groceries.rejectedRename).toBeUndefined();
  expect(phone.restart().queued).toBe(1);
});

it("keeps edits made in flight queued on top of the reply across a restart", async () => {
  const phone = handset();
  const list = phone.open().groceries;
  const fields = { text: "milk" };
  list.edit(put(20, fields));
  fields.text = "changed by caller";
  expect(list.items).toEqual([item({ text: "milk" })]);

  const exchange = await household();
  const request = list.sync(exchange);
  list.edit(put(21, { checked: true }));
  expect(await list.sync(exchange)).toBe(false);
  expect(await request).toBe(true);
  const restarted = phone.restart();
  expect(restarted.queued).toBe(1);
  expect(restarted.items).toEqual([item({ text: "milk", checked: true })]);
  let next;
  expect(
    await restarted.sync((scope, request) => {
      next = request;
      return exchange(scope, request);
    }),
  ).toBe(true);
  expect(next).toEqual({ cursor: 1, ops: [put(21, { checked: true })] });
  expect(phone.restart().queued).toBe(0);
});

it("restarts at the last saved batch after losing a reply and leaves edits made in flight for the next sync", async () => {
  const server = new FakeServer();
  server.publish(home, fixture("Home").initial);
  // Prepare a large queue in memory so setup needs only one SQLite write.
  const seed = disposableDevice();
  const offline = new Library(seed, home, server.fetch).groceries;
  const ops = Array.from({ length: 513 }, (_, i) => put(100 + i, { text: String(i) }));
  for (const op of ops) offline.edit(op);
  const phone = handset(seed.cache);
  const list = phone.open().groceries;
  const later = put(700, { checked: true });
  const sent: { cursor: number; ops: readonly Op[] }[] = [];
  const push = list.sync(async (scope, request) => {
    sent.push(request);
    const answer = await server.exchange(scope, request);
    if (sent.length === 2) throw new Error("Lost reply");
    return answer;
  });
  list.edit(later);
  expect(await push).toBe(false);
  expect(sent).toEqual([
    { cursor: 0, ops: ops.slice(0, 256) },
    { cursor: 256, ops: ops.slice(256, 512) },
  ]);
  const retry = phone.restart();
  expect(retry.queued).toBe(258);
  expect(retry.items).toEqual([item({ text: "512", checked: true })]);
  const requests: typeof sent = [];
  const final = put(701, { text: "rice" }, rice);
  const replay = retry.sync((scope, request) => {
    requests.push(request);
    return server.exchange(scope, request);
  });
  retry.edit(final);
  expect(await replay).toBe(true);
  expect(requests).toEqual([sent[1], { cursor: 512, ops: [...ops.slice(512), later] }]);
  expect(phone.restart().queued).toBe(1);
  expect(await server.exchange(home, { cursor: 0, ops: [] })).toEqual({
    cursor: 514,
    rows: [item({ text: "512", checked: true })],
  });
});

it("reports a deletion once when it beats a check made during a pull", async () => {
  const exchange = await household();
  const phone = handset().open().groceries;
  const tablet = handset().open().groceries;
  phone.edit(put(20, { text: "rice", checked: false }, rice));
  expect(await phone.sync(exchange)).toBe(true);
  expect(await tablet.sync(exchange)).toBe(true);
  tablet.edit({ type: "delete", kind: "grocery", rowId: rice, opId: id(21) });
  expect(await tablet.sync(exchange)).toBe(true);

  const pull = phone.sync(exchange);
  const tick = put(22, { checked: true }, rice);
  phone.edit(tick);
  expect(phone.items).toEqual([item({ text: "rice", checked: true }, rice)]);
  expect(await pull).toBe(true);
  expect(phone.items).toEqual([]);
  expect(phone.queued).toBe(1);
  expect(phone.conflicts).toEqual({ deleted: 1, overwritten: new Set() });

  let next;
  expect(
    await phone.sync((scope, request) => {
      next = request;
      return exchange(scope, request);
    }),
  ).toBe(true);
  expect(next).toEqual({ cursor: 2, ops: [tick] });
  expect(phone.queued).toBe(0);
  expect(phone.items).toEqual([]);
  expect(phone.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
});

it("keeps a local deletion quiet whether sent before or queued after an in-flight check", async () => {
  const list = handset().open().groceries;
  const rows = [item({ text: "milk" }), item({ text: "rice" }, rice)];
  expect(await list.sync(() => Promise.resolve({ cursor: 2, rows }))).toBe(true);
  list.edit({ type: "delete", kind: "grocery", rowId: milk, opId: id(20) });
  const deleted = rows.map((row) => ({ ...row, fields: {}, deleted: true }));
  const push = list.sync(() => Promise.resolve({ cursor: 4, rows: deleted }));
  list.edit(put(21, { checked: true }));
  list.edit(put(22, { checked: true }, rice));
  list.edit({ type: "delete", kind: "grocery", rowId: rice, opId: id(23) });
  expect(await push).toBe(true);
  expect(list.items).toEqual([]);
  expect(list.queued).toBe(3);
  expect(list.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
});

it("keeps the cursor when a confirmed delete reappears instead of a new grocery item", async () => {
  const exchange = await household();
  const phone = handset();
  const list = phone.open().groceries;
  list.edit({ type: "delete", kind: "grocery", rowId: milk, opId: id(20) });
  expect(await list.sync(exchange)).toBe(true);
  const deleted = { ...item({}), deleted: true };
  expect(await exchange(home, { cursor: 0, ops: [] })).toEqual({ cursor: 1, rows: [deleted] });
  const added = item({ text: "rice" }, rice);
  expect(await exchange(home, { cursor: 1, ops: [put(21, added.fields, rice)] })).toEqual({ cursor: 2, rows: [added] });

  const reopened = phone.restart();
  for (const invalid of [deleted, item({ text: "milk" })]) {
    expect(await reopened.sync(() => Promise.resolve({ cursor: 2, rows: [invalid] }))).toBe(false);
  }

  const retry = phone.restart();
  retry.edit(put(22, { checked: true }));
  expect(await retry.sync(exchange)).toBe(true);
  expect(retry.queued).toBe(0);
  expect(phone.restart().items).toEqual([added]);
});

it("accepts the largest Postgres integer cursor and rejects overflow without clearing the queue", async () => {
  const phone = handset();
  const list = phone.open().groceries;
  const maximum = 2_147_483_647;
  const rows = [item({ text: "milk" })];
  list.edit(put(20, { text: "milk" }));
  expect(await list.sync(() => Promise.resolve({ cursor: maximum + 1, rows }))).toBe(false);
  const retry = phone.restart();
  expect(retry.queued).toBe(1);
  expect(await retry.sync(() => Promise.resolve({ cursor: maximum, rows }))).toBe(true);
  expect(phone.restart().items).toEqual(rows);
});

it("rejects a cursor that cannot cover two live puts and the other returned rows", async () => {
  const exchange = await household();
  const phone = handset();
  const list = phone.open().groceries;
  const first = put(20, { text: "milk" });
  const second = put(21, { text: "rice" });
  list.edit(first);
  list.edit(second);

  // A lost reply to the first put arrives after the second put has been queued.
  const stale = await exchange(home, { cursor: 0, ops: [first] });
  expect(stale).toEqual({ cursor: 1, rows: [item({ text: "milk" })] });
  expect(await list.sync(() => Promise.resolve(stale))).toBe(false);
  const retry = phone.restart();
  expect(retry.queued).toBe(2);
  expect(retry.items).toEqual([item({ text: "rice" })]);

  const other = item({ text: "oats" }, rice);
  const both = { cursor: 2, rows: [item({ text: "rice" }), other] };
  expect(await retry.sync(() => Promise.resolve(both))).toBe(false);
  // The first put is a retry. Its original sequence still counts from this cursor.
  expect(await retry.sync(exchange)).toBe(true);
  expect(retry.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
  expect(await exchange(home, { cursor: 0, ops: [] })).toEqual({ cursor: 2, rows: [item({ text: "rice" })] });
  expect(retry.queued).toBe(0);
  const reopened = phone.restart();
  expect(reopened.items).toEqual([item({ text: "rice" })]);

  // Even identical puts with fresh IDs each advance the cursor from 2.
  reopened.edit(put(22, { text: "rice" }));
  reopened.edit(put(23, { text: "rice" }));
  const unchanged = [item({ text: "rice" })];
  expect(await reopened.sync(() => Promise.resolve({ cursor: 3, rows: unchanged }))).toBe(false);
  expect(await reopened.sync(exchange)).toBe(true);
  expect(await exchange(home, { cursor: 2, ops: [] })).toEqual({ cursor: 4, rows: unchanged });
});

it("allows a later rewrite on replay and a single delete that beats several offline edits", async () => {
  const exchange = await household();
  const phone = handset();
  const list = phone.open().groceries;
  const sent = [
    put(20, { text: "milk" }),
    put(21, { text: "rice" }),
    put(22, { checked: true }, rice),
    put(23, { checked: false }, rice),
  ];
  for (const op of sent) list.edit(op);

  await exchange(home, { cursor: 0, ops: [{ type: "delete", kind: "grocery", rowId: rice, opId: id(24) }] });
  const lost = await exchange(home, { cursor: 0, ops: sent });
  const deleted = { ...item({}, rice), deleted: true };
  expect(lost).toEqual({ cursor: 3, rows: [deleted, item({ text: "rice" })] });
  const rewritten = await exchange(home, { cursor: 0, ops: [put(25, { text: "milk" })] });
  expect(rewritten).toEqual({ cursor: 4, rows: [deleted, item({ text: "milk" })] });

  const retry = phone.restart();
  expect(await retry.sync(() => Promise.resolve({ ...rewritten, cursor: 3 }))).toBe(false);
  expect(retry.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
  expect(await retry.sync(exchange)).toBe(true);
  expect(retry.conflicts).toEqual({ deleted: 1, overwritten: new Set([milk]) });
  expect(retry.queued).toBe(0);
  expect(phone.restart().items).toEqual([item({ text: "milk" })]);
});

it("reports only sent fields still affected after edits made during sync", async () => {
  const phone = handset();
  const list = phone.open().groceries;
  list.edit(put(20, { text: "oat milk", checked: false }));
  list.edit(put(21, { text: "rice" }, rice));
  list.edit(put(22, { text: "milk" }, otherMilk));
  const rows = [
    item({ text: "soy milk", checked: true }),
    item({ text: "brown rice" }, rice),
    { ...item({}, otherMilk), deleted: true },
  ];
  const push = list.sync(() => Promise.resolve({ cursor: 5, rows }));
  list.edit(put(23, { checked: true }));
  list.edit(put(24, { text: "wild rice" }, rice));
  list.edit({ type: "delete", kind: "grocery", rowId: otherMilk, opId: id(25) });
  expect(await push).toBe(true);
  expect(list.queued).toBe(3);
  expect(list.items).toEqual([item({ text: "soy milk", checked: true }), item({ text: "wild rice" }, rice)]);
  expect(list.conflicts).toEqual({ deleted: 0, overwritten: new Set([milk]) });
  list.edit(put(26, { text: "almond milk" }));
  expect(list.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
});

it("publishes a lost edit only after saving the reply and only for that session", async () => {
  const phone = handset();
  const list = phone.open().groceries;
  list.edit(put(20, { text: "milk" }));
  const reply = () => Promise.resolve({ cursor: 2, rows: [item({ text: "soy milk" })] });
  phone.db.exec("PRAGMA query_only = ON");
  expect(await list.sync(reply)).toBe(false);
  expect(list.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
  expect(list.queued).toBe(1);
  phone.db.exec("PRAGMA query_only = OFF");
  expect(await list.sync(reply)).toBe(true);
  expect(list.conflicts).toEqual({ deleted: 0, overwritten: new Set([milk]) });
  list.edit(put(21, { checked: true }));
  expect(list.conflicts).toEqual({ deleted: 0, overwritten: new Set([milk]) });
  const late = list.sync(() => Promise.resolve({ cursor: 3, rows: [{ ...item({}), deleted: true }] }));
  const other = phone.open({ ...home, household: id(2) });
  expect(await late).toBe(false);
  expect(list.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
  expect(other.groceries.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
  const resumed = phone.open().groceries;
  expect(resumed.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
  expect(resumed.queued).toBe(1);
  expect(resumed.items).toEqual([item({ text: "soy milk", checked: true })]);
});

it("keeps sent edits on disk when a live reply omits a field", async () => {
  const phone = handset();
  const list = phone.open().groceries;
  const added = { text: "milk", checked: true };
  list.edit(put(20, added));
  expect(await list.sync(() => Promise.resolve({ cursor: 1, rows: [item({ text: "milk" })] }))).toBe(false);

  const retry = phone.restart();
  expect(retry.queued).toBe(1);
  expect(retry.items).toEqual([item(added)]);
  retry.edit(put(21, { "source:a": null }));
  expect(await retry.sync(() => Promise.resolve({ cursor: 2, rows: [item(added)] }))).toBe(false);

  // Another device can change a field after a lost reply. Its value takes precedence.
  const replay = phone.restart();
  expect(replay.queued).toBe(2);
  const newer = item({ text: "oat milk", checked: false, "source:a": null });
  expect(await replay.sync(() => Promise.resolve({ cursor: 3, rows: [newer] }))).toBe(true);
  expect(replay.queued).toBe(0);
  expect(phone.restart().items).toEqual([newer]);
});

it("rejects a pull missing a confirmed field but accepts a delete over a local edit", async () => {
  const phone = handset();
  const list = phone.open().groceries;
  const original = item({ text: "milk", "source:a": null });
  expect(await list.sync(() => Promise.resolve({ cursor: 1, rows: [original] }))).toBe(true);
  expect(await list.sync(() => Promise.resolve({ cursor: 2, rows: [item({ text: "oat milk" })] }))).toBe(false);

  const retry = phone.restart();
  expect(retry.items).toEqual([original]);
  retry.edit(put(20, { checked: true }));
  const deleted = { ...item({}), deleted: true };
  expect(await retry.sync(() => Promise.resolve({ cursor: 2, rows: [deleted] }))).toBe(true);
  expect(retry.queued).toBe(0);
  expect(phone.restart().items).toEqual([]);
});

it("isolates queues by account and household, revoking old readers and late replies", async () => {
  const phone = handset();
  const old = phone.open();
  old.groceries.edit(put(20, { text: "milk" }));
  const reply = () => Promise.resolve({ cursor: 1, rows: [item({ text: "milk" })] });
  const pending = old.groceries.sync(reply);
  const others = [
    { ...home, account: "Sam's" },
    { ...home, household: id(2) },
  ];
  for (const scope of others) {
    const list = phone.open(scope).groceries;
    expect(list.items).toEqual([]);
    list.edit(put(20, { text: "rice" }));
  }
  const current = phone.open();
  expect(await pending).toBe(false);
  expect(old.groceries.items).toEqual([]);
  expect(() => {
    old.groceries.edit(put(21, { checked: true }));
  }).toThrow("Signed out");
  old.logout();
  expect(current.groceries.queued).toBe(1);
  expect(current.groceries.items).toEqual([item({ text: "milk" })]);

  const late = current.groceries.sync(reply);
  expect(() => {
    current.logout();
  }).toThrow("Unsent grocery edits");
  expect(current.status).toBe("signed-out");
  expect(current.groceries.items).toEqual([]);
  expect(await late).toBe(false);
  expect(() => {
    phone.open().logout();
  }).toThrow("Unsent grocery edits");
  const recovered = phone.restart();
  expect(recovered.queued).toBe(1);
  expect(await recovered.sync(reply)).toBe(true);
  phone.open().logout();
  expect(phone.restart().items).toEqual([]);
  for (const scope of others) expect(phone.open(scope).groceries.items).toEqual([item({ text: "rice" })]);
});

it("rejects malformed replies and refuses to overwrite a damaged or misplaced queue", async () => {
  const device = disposableDevice();
  const recipes = new FakeServer();
  recipes.publish(home, fixture("Home").initial);
  const reader = new Library(device, home, recipes.fetch);
  const list = reader.groceries;
  list.edit(put(20, { checked: true }));
  expect(() => {
    list.edit(put(20, { checked: false }));
  }).toThrow();
  expect(() => {
    list.edit(put(21, { text: "invalid\0field" }));
  }).toThrow();

  expect(() => {
    list.edit(put(21, { ["__proto__"]: "hidden" }));
  }).toThrow();

  const row = item({ checked: true });
  for (const reply of [
    { cursor: 0, rows: [] },
    { cursor: 1, rows: [] },
    { cursor: 1, rows: [item({}, rice)] },
    { cursor: 2, rows: [row, row] },
    { cursor: 1, rows: [{ ...row, deleted: true }] },
  ])
    expect(await list.sync(() => Promise.resolve(reply))).toBe(false);
  expect(list.queued).toBe(1);
  expect(await reader.refresh()).toBe(true);

  const entry = [...device.cache].find(([key]) => key !== scopeKey(home));
  if (!entry) throw new Error("Missing grocery queue");
  const [key, saved] = entry;
  for (const text of ["{", saved.replace(home.account, "other"), saved.replace(id(20), "bad-id")]) {
    device.cache.set(key, text);
    const recovered = new Library(device, home, recipes.fetch);
    expect(recovered.hasSnapshot).toBe(true);
    expect(() => recovered.groceries.items).toThrow();
    expect(() => {
      recovered.groceries.edit(put(21, {}));
    }).toThrow();
    expect(device.cache.get(key)).toBe(text);
  }
});
