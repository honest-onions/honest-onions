import type { Fields, Op } from "@honestonions/household-sync/client";
import { expect, it } from "vitest";
import { disposableDevice, FakeServer } from "../src/fakes.ts";
import { groceryExchange } from "../src/grocery-exchange.ts";
import type { Exchange } from "../src/groceries.ts";
import { Library, type Scope } from "../src/library.ts";
import { refusedPut, refusePut } from "./grocery-refusal.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const home = { account: "Alex", household: id(1) };
const put = (n: number, fields: Fields, rowId = id(2)): Op => ({
  type: "put",
  kind: "grocery",
  rowId,
  opId: id(n),
  fields,
});
const row = (text: string, rowId = id(2)) => ({ kind: "grocery", rowId, fields: { text }, deleted: false });
const response = (body: string, status = 200) => Promise.resolve({ status, text: () => Promise.resolve(body) });
const recipes = new FakeServer();
type Request = Scope & Parameters<Exchange>[1];

it("counts the escaped UTF-8 envelope, commas and multibyte labels before reaching 256 operations", async () => {
  const scope = { ...home, account: 'Alex "李" 🍐' };
  const phone = new Library(disposableDevice(), scope, recipes.fetch).groceries;
  const text = "\u0001梨".repeat(512);
  const ops = Array.from({ length: 256 }, (_, i) => put(100 + i, { text }));
  for (const op of ops) phone.edit(op);
  const bodies: string[] = [];
  const sync = groceryExchange((_path, { body }) => {
    bodies.push(body);
    const batch = JSON.parse(body) as Request;
    return response(JSON.stringify({ cursor: batch.cursor + batch.ops.length, rows: [row(text)] }));
  });

  expect(await phone.sync(sync)).toBe(true);
  expect(bodies).toHaveLength(2);
  const [first, last] = bodies.map((body) => JSON.parse(body) as Request);
  if (!first || !last) throw new Error("missing batch");
  for (const body of bodies) expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1_048_576);
  const longer = JSON.stringify({ ...first, ops: [...first.ops, last.ops[0]] });
  expect(longer.length).toBeLessThan(1_048_576);
  expect(Buffer.byteLength(longer)).toBeGreaterThan(1_048_576);
  expect(first).toEqual({ ...scope, cursor: 0, ops: ops.slice(0, first.ops.length) });
  expect(last).toEqual({ ...scope, cursor: first.ops.length, ops: ops.slice(first.ops.length) });
  expect(phone.queued).toBe(0);
});

it("refuses invalid wire fields and identities before sending, keeping the entire batch", async () => {
  let calls = 0;
  const sync = groceryExchange(() => {
    calls++;
    return response("{}", 422);
  });
  for (const [scope, edit] of [
    [home, put(11, { text: " " })],
    [home, put(11, { text: "a".repeat(1025) })],
    [home, put(11, { checked: "true" })],
    [home, put(11, { text: "milk", product: null })],
    [home, put(11, { "source:1": "private" })],
    [home, put(11, {})],
    [home, put(11, { text: "milk" }, "00000000-0000-0000-0000-000000000001")],
    [{ ...home, account: "a".repeat(257) }, put(11, { text: "milk" })],
    [{ ...home, household: "Home" }, put(11, { text: "milk" })],
  ] as const) {
    const phone = new Library(disposableDevice(), scope, recipes.fetch).groceries;
    phone.edit(put(10, { text: "rice" }));
    phone.edit(edit);
    expect(await phone.sync(sync)).toBe(false);
    expect(phone.syncFailure).toBe("rejected");
    expect(phone.rejectedRename).toBeUndefined();
    expect(phone.queued).toBe(2);
  }
  expect(calls).toBe(0);
});

it("keeps a rename on ambiguous problems, malformed pointers and unrelated failures", async () => {
  const phone = new Library(disposableDevice(), home, recipes.fetch).groceries;
  expect(await phone.sync(() => Promise.resolve({ cursor: 1, rows: [row("milk")] }))).toBe(true);
  phone.edit(put(10, { text: "cream" }));
  const problem = refusedPut(0);
  const body = JSON.stringify(problem);
  for (const invalid of [
    { ...problem, type: "other" },
    { ...problem, status: 400 },
    { ...problem, instance: "unknown" },
    { ...problem, errors: [] },
    { ...problem, errors: [...problem.errors, ...problem.errors] },
    { ...problem, errors: [{ ...problem.errors[0], code: "invalid_type" }] },
    ...["/body/cursor", "/body/ops/0/fields/text", "/body/ops/00/fields", "/body/ops/1/fields"].map((pointer) => ({
      ...problem,
      errors: [{ pointer, code: "custom" }],
    })),
  ]) {
    expect(await phone.sync(groceryExchange(() => response(JSON.stringify(invalid), 422)))).toBe(false);
    expect(phone.syncFailure).toBe("rejected");
    expect(phone.rejectedRename).toBeUndefined();
  }
  for (const exchange of [
    groceryExchange(() => response(body.replace("{", '{"status":422,'), 422)),
    groceryExchange(() => Promise.resolve({ status: 422, text: () => Promise.reject(new Error("offline")) })),
    groceryExchange(() => Promise.reject(new Error("offline"))),
    ...[401, 404, 413, 500].map((status) => groceryExchange(() => response(body, status))),
  ]) {
    expect(await phone.sync(exchange)).toBe(false);
    expect(phone.rejectedRename).toBeUndefined();
    expect(phone.queued).toBe(1);
    expect(phone.items).toEqual([row("cream")]);
  }
});

it("never offers to discard an add, tick, combined edit, delete or an impossible rename", async () => {
  const rename = put(10, { text: "cream" });
  const remove: Op = { type: "delete", kind: "grocery", opId: id(11), rowId: id(2) };
  for (const ops of [
    [put(12, { text: "rice" }, id(3))],
    [put(12, { checked: true })],
    [put(12, { text: "cream", checked: false })],
    [remove],
    [remove, rename],
    [put(12, { text: "other" }), rename],
  ]) {
    const phone = new Library(disposableDevice(), home, recipes.fetch).groceries;
    expect(await phone.sync(() => Promise.resolve({ cursor: 1, rows: [row("milk")] }))).toBe(true);
    for (const op of ops) phone.edit(op);
    expect(await phone.sync(refusePut(ops.length - 1))).toBe(false);
    expect(phone.rejectedRename).toBeUndefined();
    expect(phone.queued).toBe(ops.length);
  }
});

it("ties a refusal to this account and request and invalidates its action on any retry", async () => {
  const phone = new Library(disposableDevice(), home, recipes.fetch).groceries;
  expect(await phone.sync(() => Promise.resolve({ cursor: 1, rows: [row("milk")] }))).toBe(true);
  phone.edit(put(10, { text: "cream" }));
  const refuse = refusePut(0);
  let stale: unknown;
  expect(
    await phone.sync((scope, request) =>
      refuse(scope, request).catch((error: unknown) => {
        stale = error;
        throw error;
      }),
    ),
  ).toBe(false);
  const first = phone.rejectedRename;
  expect(first?.itemNumber).toBe(1);
  if (!(stale instanceof Error)) throw new Error("Missing rejection");
  const rejected = stale;
  const retry = phone.sync(() => Promise.reject(rejected));
  expect(first?.discard()).toBe(false);
  expect(await retry).toBe(false);
  expect(phone.rejectedRename).toBeUndefined();
  expect(await phone.sync((scope, request) => refuse({ ...scope, account: "Sam" }, request))).toBe(false);
  expect(phone.rejectedRename).toBeUndefined();
  expect(await phone.sync((scope, request) => refuse(scope, { ...request, cursor: 0 }))).toBe(false);
  expect(phone.rejectedRename).toBeUndefined();
  expect(await phone.sync(refuse)).toBe(false);
  expect(first?.discard()).toBe(false);
  expect(phone.queued).toBe(1);
  expect(phone.rejectedRename?.discard()).toBe(true);
  expect(phone.queued).toBe(0);
});

it("needs a fresh refusal per rename, even when a queued deletion hides the item", async () => {
  const phone = new Library(disposableDevice(), home, recipes.fetch).groceries;
  expect(await phone.sync(() => Promise.resolve({ cursor: 1, rows: [row("milk")] }))).toBe(true);
  phone.edit(put(10, { text: "cream" }));
  phone.edit(put(11, { text: "oat milk" }));
  expect(await phone.sync(refusePut(0))).toBe(false);
  const first = phone.rejectedRename;
  expect(first?.discard()).toBe(true);
  expect(phone.items).toEqual([row("oat milk")]);
  expect(phone.rejectedRename).toBeUndefined();
  phone.edit({ type: "delete", kind: "grocery", opId: id(12), rowId: id(2) });
  expect(await phone.sync(refusePut(0))).toBe(false);
  expect(first?.discard()).toBe(false);
  expect(phone.rejectedRename?.itemNumber).toBeUndefined();
  expect(phone.rejectedRename?.discard()).toBe(true);
  expect(phone.queued).toBe(1);
  expect(phone.items).toEqual([]);
});

it("removes only the indicated rename from a later batch and preserves edits appended during sync", async () => {
  const phone = new Library(disposableDevice(), home, recipes.fetch).groceries;
  expect(await phone.sync(() => Promise.resolve({ cursor: 1, rows: [row("milk")] }))).toBe(true);
  for (let i = 0; i < 256; i++) phone.edit(put(100 + i, { text: "rice" }, id(3)));
  const tick = put(400, { checked: true });
  const later = put(402, { text: "peas" }, id(4));
  const appended = put(403, { checked: false }, id(3));
  phone.edit(tick);
  phone.edit(put(401, { text: "cream" }));
  phone.edit(later);
  const refuse = refusePut(1);
  const push = phone.sync((scope, request) =>
    request.cursor === 1 ? Promise.resolve({ cursor: 257, rows: [row("rice", id(3))] }) : refuse(scope, request),
  );
  phone.edit(appended);
  expect(await push).toBe(false);
  expect(phone.queued).toBe(4);
  const review = phone.rejectedRename;
  expect(review?.editNumber).toBe(2);
  expect(review?.discard()).toBe(true);
  expect(review?.discard()).toBe(false);
  expect(phone.syncFailure).toBeUndefined();
  expect(phone.rejectedRename).toBeUndefined();
  let retried;
  await phone.sync((_, request) => {
    retried = request;
    return Promise.reject(new Error("offline"));
  });
  expect(retried).toEqual({ cursor: 257, ops: [tick, later, appended] });
});

it("never acknowledges a failed status, malformed JSON or a non-grocery response", async () => {
  const phone = new Library(disposableDevice(), home, recipes.fetch).groceries;
  phone.edit(put(10, { text: "milk" }));
  const milk = row("milk");
  const reply = JSON.stringify({ cursor: 1, rows: [milk] });
  for (const [status, body, reason] of [
    [401, reply, "access"],
    [413, reply, "rejected"],
    [422, reply, "rejected"],
    [500, reply, "unavailable"],
    [200, "private", "unavailable"],
    [200, reply.replace("{", '{"cursor":0,'), "unavailable"],
    [200, reply.replace("grocery", "pantry"), "unavailable"],
    [200, reply.replace('"text":', '"product":null,"text":'), "unavailable"],
    [200, reply.replace('"text":"milk"', '"checked":true'), "unavailable"],
  ] as const) {
    expect(await phone.sync(groceryExchange(() => response(body, status)))).toBe(false);
    expect(phone.syncFailure).toBe(reason);
    expect(phone.queued).toBe(1);
    expect(phone.items).toEqual([milk]);
  }
  expect(await phone.sync(groceryExchange(() => response(reply)))).toBe(true);
  expect(phone.syncFailure).toBeUndefined();
  expect(phone.queued).toBe(0);
});

it.each(["account", "household", "logout", "stale reply", "failed save"])(
  "stops after a saved prefix on %s and keeps the remaining IDs for the original account",
  async (change) => {
    const device = disposableDevice();
    const open = (scope = home) => new Library(device, scope, recipes.fetch);
    const reader = open();
    const ops = [
      put(10, { text: "tea" }, id(3)),
      ...Array.from({ length: 512 }, (_, i) => put(100 + i, { text: "milk" })),
    ];
    for (const op of ops) reader.groceries.edit(op);
    const requests: Request[] = [];
    let other: Library | undefined;
    let logoutError: unknown;
    const sync = groceryExchange((_path, { body }) => {
      const batch = JSON.parse(body) as Request;
      requests.push(batch);
      if (requests.length === 2) {
        if (change === "account") other = open({ ...home, account: "Sam" });
        if (change === "household") other = open({ ...home, household: id(9) });
        if (change === "logout") {
          try {
            reader.logout();
          } catch (error) {
            logoutError = error;
          }
        }
        if (change === "failed save")
          device.cache.set = () => {
            throw new Error("Full");
          };
      }
      // The second reply needs another 256 sequence numbers even for identical puts.
      if (batch.cursor === 0)
        return response(JSON.stringify({ cursor: 257, rows: [row("milk"), row("green tea", id(3))] }));
      const cursor = change === "stale reply" ? 512 : 513;
      return response(JSON.stringify({ cursor, rows: [row("milk")] }));
    });
    expect(await reader.groceries.sync(sync)).toBe(false);
    expect(requests).toEqual([
      { ...home, cursor: 0, ops: ops.slice(0, 256) },
      { ...home, cursor: 257, ops: ops.slice(256, 512) },
    ]);
    if (change === "stale reply" || change === "failed save") {
      expect(reader.groceries.syncFailure).toBe("unavailable");
      expect(reader.groceries.conflicts).toEqual({ deleted: 0, overwritten: new Set([id(3)]) });
    } else {
      if (change === "logout")
        expect(logoutError).toEqual(
          expect.objectContaining({ message: expect.stringContaining("Unsent grocery edits") }),
        );
      expect(reader.active).toBe(false);
      expect(reader.groceries.syncFailure).toBeUndefined();
      expect(reader.groceries.items).toEqual([]);
    }
    if (other) expect(other.groceries.items).toEqual([]);
    const retry = open().groceries;
    expect(retry.queued).toBe(257);
    let retried: Request | undefined;
    expect(
      await retry.sync(
        groceryExchange((_path, { body }) => {
          retried = JSON.parse(body) as Request;
          return response("", 401);
        }),
      ),
    ).toBe(false);
    expect(retried).toEqual(requests[1]);
  },
);

it("compares all saved batches with the latest reply and suppresses superseded field notices", async () => {
  const phone = new Library(disposableDevice(), home, recipes.fetch).groceries;
  phone.edit(put(10, { text: "milk" }));
  phone.edit(put(11, { text: "rice" }, id(3)));
  phone.edit(put(12, { text: "peas" }, id(4)));
  phone.edit(put(13, { text: "oil" }, id(5)));
  for (let i = 0; i < 252; i++) phone.edit(put(100 + i, { text: "salt" }, id(6)));
  phone.edit(put(400, { checked: true }, id(3)));
  phone.edit(put(401, { text: "olive oil" }, id(5)));
  const notices: (typeof phone.conflicts)[] = [];
  const sync = groceryExchange(() => {
    notices.push(phone.conflicts);
    const first = [
      row("soy milk"),
      { ...row("", id(3)), deleted: true, fields: {} },
      row("peas", id(4)),
      row("canola oil", id(5)),
      row("salt", id(6)),
    ];
    const last = [row("snow peas", id(4)), row("olive oil", id(5))];
    return response(JSON.stringify(notices.length === 1 ? { cursor: 258, rows: first } : { cursor: 260, rows: last }));
  });
  expect(await phone.sync(sync)).toBe(true);
  expect(notices[1]).toEqual({ deleted: 1, overwritten: new Set([id(2)]) });
  expect(phone.conflicts).toEqual({ deleted: 1, overwritten: new Set([id(2), id(4)]) });
  expect(phone.queued).toBe(0);
  expect(await phone.sync(groceryExchange(() => response('{"cursor":260,"rows":[]}')))).toBe(true);
  expect(phone.conflicts).toEqual({ deleted: 0, overwritten: new Set() });
});
