// Target: apps/api/test/llm.test.ts
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestDatabase, type TestServer } from "@honestonions/db/testing";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createFakeProvider } from "../src/llm/fake.ts";
import { createLlm, LlmBusyError, LlmCapExceededError, LlmUnknownModelError } from "../src/llm/llm.ts";

const ONE = "00000000-0000-4000-8000-000000000001";
const TWO = "00000000-0000-4000-8000-000000000002";
const GOOD = '{"title":"Soup"}';
const usage = { inputTokens: 10, outputTokens: 5, costMicroUsd: 40 };

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

async function setup(replies: readonly (string | Error)[], monthlyCapMicroUsd = 1_000) {
  const database = await server.freshDatabase();
  const provider = createFakeProvider(replies, usage);
  const clock = { now: new Date("2027-01-15T12:00:00Z") };
  const llm = createLlm({ db: database.db, providers: { fake: provider }, monthlyCapMicroUsd, now: () => clock.now });
  const ask = (namespace = ONE, model = "fake:small") =>
    llm.text({
      namespace,
      model,
      system: "Convert.",
      messages: [{ role: "user", content: "soup" }],
    });
  return { database, provider, clock, ask };
}

const calls = (database: TestDatabase, namespace = ONE) =>
  withNamespace(database.db, namespace, (tx) => tx.select().from(schema.llmCalls));

describe("priced text calls", () => {
  test("returns the reply unchanged and logs the call", async () => {
    const reply = '{"title":"Soup","extra":1}';
    const { database, provider, ask } = await setup([reply]);
    expect(await ask()).toEqual({ text: reply, costMicroUsd: usage.costMicroUsd });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]).toMatchObject({
      model: "small",
      system: "Convert.",
      messages: [{ role: "user", content: "soup" }],
    });
    expect(await calls(database)).toMatchObject([
      { namespaceId: ONE, model: "fake:small", ...usage, createdAt: new Date("2027-01-15T12:00:00Z") },
    ]);
  });

  test.each(["not json", '{"title":7}', ""])("leaves validation and retry decisions to the caller: %s", async (bad) => {
    const { database, provider, ask } = await setup([bad, GOOD]);
    expect(await ask()).toEqual({ text: bad, costMicroUsd: usage.costMicroUsd });
    expect(provider.requests).toHaveLength(1);
    expect(await calls(database)).toHaveLength(1);
    expect(await ask()).toEqual({ text: GOOD, costMicroUsd: usage.costMicroUsd });
    expect(await calls(database)).toHaveLength(2);
  });

  test("a provider error is passed on, unrepaired", async () => {
    const { database, provider, ask } = await setup([new Error("overloaded"), GOOD]);
    await expect(ask()).rejects.toThrow("overloaded");
    expect(provider.requests).toHaveLength(1);
    expect(await calls(database)).toEqual([]);
  });

  test("a model with no configured provider is refused", async () => {
    const { provider, ask } = await setup([GOOD]);
    for (const model of ["other:small", "small", "toString:x"]) {
      await expect(ask(ONE, model)).rejects.toThrow(LlmUnknownModelError);
    }
    expect(provider.requests).toEqual([]);
  });

  test("the model keeps everything after the first colon", async () => {
    const { provider, ask } = await setup([GOOD]);
    await ask(ONE, "fake:vendor/model:free");
    expect(provider.requests[0]?.model).toBe("vendor/model:free");
  });
});

describe("the monthly cap", () => {
  test("refuses a call once the namespace has spent it, and only that namespace", async () => {
    const { database, provider, ask } = await setup([GOOD, GOOD, GOOD, GOOD], 80);
    await ask();
    await ask();
    await expect(ask()).rejects.toThrow(LlmCapExceededError);
    expect(provider.requests).toHaveLength(2);
    expect(await ask(TWO)).toEqual({ text: GOOD, costMicroUsd: usage.costMicroUsd });
    expect(await calls(database)).toHaveLength(2);
    expect(await calls(database, TWO)).toHaveLength(1);
  });

  test("a second worker yields while another worker charges the same namespace", async () => {
    const { database, provider, ask, clock } = await setup([GOOD, GOOD], 40);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    vi.spyOn(provider, "complete").mockImplementationOnce(async () => {
      entered.resolve(undefined);
      await release.promise;
      return { text: GOOD, ...usage };
    });
    const first = ask();
    await Promise.race([entered.promise, first]);
    const other = createLlm({
      db: database.db,
      providers: { fake: provider },
      monthlyCapMicroUsd: 40,
      now: () => clock.now,
    });
    // Postgres accepts both UUID spellings for the same tenant.
    const second = () =>
      other.text({ namespace: ONE.replaceAll("-", ""), model: "fake:large", system: "", messages: [] });
    try {
      await expect(second()).rejects.toThrow(LlmBusyError);
      expect(await ask(TWO)).toMatchObject({ text: GOOD });
    } finally {
      release.resolve(undefined);
    }
    await first;
    await expect(second()).rejects.toThrow(LlmCapExceededError);
    expect(await calls(database)).toHaveLength(1);
    expect(await calls(database, TWO)).toHaveLength(1);
  });

  test("starts over each UTC month", async () => {
    const { clock, ask } = await setup([GOOD, GOOD], 40);
    clock.now = new Date("2027-01-31T23:59:59Z");
    await ask();
    await expect(ask()).rejects.toThrow(LlmCapExceededError);
    clock.now = new Date("2027-02-01T00:00:00Z");
    expect(await ask()).toEqual({ text: GOOD, costMicroUsd: usage.costMicroUsd });
  });

  test("also stops a caller's retry after an unusable reply", async () => {
    const { provider, ask } = await setup(["no", GOOD], 40);
    expect((await ask()).text).toBe("no");
    await expect(ask()).rejects.toThrow(LlmCapExceededError);
    expect(provider.requests).toHaveLength(1);
  });
});
