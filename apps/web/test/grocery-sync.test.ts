// Exercise the real mobile queue alongside the typed web client against one
// in-process API. Only the HTTP transport and device storage are test doubles.
import { randomUUID } from "node:crypto";
import createClient from "openapi-fetch";
import { beforeAll, expect, test } from "vitest";
// Exercise loading the mobile schemas before Hono adds OpenAPI support to Zod.
import { groceryExchange } from "../../mobile/src/grocery-exchange.ts";
import { groceryHouseholds, startTestServer, type TestServer } from "../../api/test/grocery-fixture.ts";
import { Library } from "../../mobile/src/library.ts";
import type { Exchange } from "../../mobile/src/groceries.ts";
import type { paths } from "../src/api/schema.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
  return () => server.stop();
}, 60_000);

async function setup() {
  const { app, mine, signUp } = await groceryHouseholds(await server.freshDatabase());
  const cook = await signUp("cook", mine.id);
  const web = createClient<paths>({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      request.headers.set("Cookie", mine.session);
      return app.request(request);
    },
  });
  const items = async () => {
    const result = await web.GET("/api/v1/grocery");
    if (!result.data) throw new Error("missing web list");
    return result.data.items;
  };
  const exchange = (session: string) =>
    groceryExchange(async (path, request) =>
      app.request(path, { ...request, headers: { ...request.headers, Cookie: session } }),
    );
  const phone = new Library({ cache: new Map() }, cook.scope, () => Promise.reject(new Error("offline"))).groceries;
  const sync = exchange(cook.session);
  const loseReply: Exchange = async (scope, batch) => {
    await sync(scope, batch);
    throw new Error("lost reply");
  };
  return { web, items, phone, sync, loseReply, switched: exchange(mine.session) };
}

const put = (rowId: string, fields: Record<string, string | boolean>) => ({
  type: "put" as const,
  kind: "grocery",
  opId: randomUUID(),
  rowId,
  fields,
});

test("a cook can retry a manual edit, see a web tick and keep stale edits from undoing a web deletion", async () => {
  const { phone, web, items, switched, sync, loseReply } = await setup();
  const id = randomUUID();
  phone.edit(put(id, { text: "milk" }));
  expect(await phone.sync(switched)).toBe(false);
  expect(phone.syncFailure).toBe("access");
  expect(phone.queued).toBe(1);
  expect(await items()).toEqual([]);
  expect(await phone.sync(sync)).toBe(true);
  expect(phone.syncFailure).toBeUndefined();
  expect(phone.queued).toBe(0);
  expect(await items()).toMatchObject([{ id, text: "milk", checked: false }]);

  phone.edit(put(id, { text: "oat milk" }));
  expect(await phone.sync(loseReply)).toBe(false);
  expect(await items()).toMatchObject([{ id, text: "oat milk" }]);
  const params = { path: { id } };
  expect((await web.PATCH("/api/v1/grocery/{id}", { params, body: { checked: true } })).response.status).toBe(204);
  expect(await phone.sync(sync)).toBe(true);
  expect(phone.items).toEqual([
    { rowId: id, kind: "grocery", deleted: false, fields: { text: "oat milk", checked: true } },
  ]);
  phone.edit(put(id, { checked: false }));
  expect((await web.DELETE("/api/v1/grocery/{id}", { params })).response.status).toBe(204);
  expect(await phone.sync(sync)).toBe(true);
  expect(phone.items).toEqual([]);
  phone.edit(put(id, { text: "whole milk" }));
  expect(await phone.sync(sync)).toBe(true);
  expect(phone.queued).toBe(0);
  expect(await items()).toEqual([]);
});

test("the authorized mobile transport drains a queue larger than one request in order", async () => {
  const { phone, items, sync } = await setup();
  const id = randomUUID();
  phone.edit(put(id, { text: "milk" }));
  for (let i = 1; i < 256; i++) phone.edit(put(id, { checked: i % 2 === 1 }));
  phone.edit(put(id, { text: "oat milk" }));
  const batches: [number, number][] = [];
  expect(
    await phone.sync((scope, request) => {
      batches.push([request.cursor, request.ops.length]);
      return sync(scope, request);
    }),
  ).toBe(true);
  expect(batches).toEqual([
    [0, 256],
    [256, 1],
  ]);
  expect(phone.queued).toBe(0);
  expect(await items()).toMatchObject([{ id, text: "oat milk", checked: true }]);
});

test("a refused recipe rename keeps its entire batch until the cook discards just that rename", async () => {
  const { web, items, phone, sync } = await setup();
  const result = await web.POST("/api/v1/grocery/from-recipe", { body: { ref: "pie-dough" } });
  expect(result.response.status).toBe(201);
  expect(await phone.sync(sync)).toBe(true);
  const original = await items();
  const [recipe] = original;
  if (!recipe) throw new Error("missing recipe item");
  const add = put(randomUUID(), { text: "milk" });
  phone.edit(add);
  phone.edit(put(recipe.id, { text: "oat milk" }));
  expect(await phone.sync(sync)).toBe(false);
  expect(phone.syncFailure).toBe("rejected");
  expect(phone.queued).toBe(2);
  expect(await items()).toEqual(original);

  const tick = put(recipe.id, { checked: true });
  phone.edit(tick);
  expect(await phone.sync(sync)).toBe(false);
  expect(phone.queued).toBe(3);
  expect(await items()).toEqual(original);
  const refusal = phone.rejectedRename;
  expect(refusal?.editNumber).toBe(2);
  expect(refusal?.discard()).toBe(true);
  expect(phone.queued).toBe(2);
  expect(phone.items.find((row) => row.rowId === recipe.id)?.fields).toEqual({ text: recipe.text, checked: true });
  expect(await items()).toEqual(original);

  let sent;
  expect(
    await phone.sync((scope, request) => {
      sent = request.ops;
      return sync(scope, request);
    }),
  ).toBe(true);
  expect(sent).toEqual([add, tick]);
  expect(phone.queued).toBe(0);
  const saved = await items();
  expect(saved.find((row) => row.id === recipe.id)).toEqual({ ...recipe, checked: true });
  expect(saved.find((row) => row.id === add.rowId)).toMatchObject({ text: "milk", checked: false });
});

test("retrying a device untick never folds in a newer web addition or exposes pinned recipe fields", async () => {
  const { web, items, phone, sync, loseReply } = await setup();
  const add = async () => {
    const result = await web.POST("/api/v1/grocery/from-recipe", { body: { ref: "pie-dough" } });
    expect(result.response.status).toBe(201);
  };
  const butter = async () => (await items()).filter((row) => row.product === "p-s5n6zst43dr");
  await add();
  const [original] = await butter();
  if (!original) throw new Error("missing butter");
  expect(await phone.sync(sync)).toBe(true);
  const visible = (id: string) => phone.items.find((item) => item.rowId === id);
  expect(visible(original.id)).toEqual({
    kind: "grocery",
    rowId: original.id,
    deleted: false,
    fields: { text: original.text, checked: false },
  });

  phone.edit(put(original.id, { checked: true }));
  expect(await phone.sync(sync)).toBe(true);
  await add();
  const second = (await butter()).find((row) => !row.checked);
  if (!second) throw new Error("missing second item");
  expect(await phone.sync(sync)).toBe(true);
  expect(visible(second.id)).toBeDefined();
  phone.edit(put(original.id, { checked: false }));
  expect(await phone.sync(loseReply)).toBe(false);
  expect(await butter()).toEqual([{ ...original, totals: ["5 sticks"] }]);

  const params = { path: { id: original.id } };
  expect((await web.PATCH("/api/v1/grocery/{id}", { params, body: { checked: true } })).response.status).toBe(204);
  await add();
  const beforeRetry = await butter();
  const latest = beforeRetry.find((row) => !row.checked);
  if (!latest) throw new Error("missing newest item");
  expect(await phone.sync(sync)).toBe(true);
  expect(phone.queued).toBe(0);
  expect(visible(second.id)).toBeUndefined();
  expect(visible(original.id)?.fields).toEqual({ text: original.text, checked: true });
  expect(visible(latest.id)?.fields).toEqual({ text: original.text, checked: false });
  expect(await butter()).toEqual(beforeRetry);
});
