import { schema, withNamespace } from "@honestonions/db";
import { startTestServer } from "@honestonions/db/testing";
import { buildLibrary, wrapLibrary } from "@honestonions/engines/core";
import { Bundle, Version, versionId } from "@honestonions/recipe-schema";
import { readFileSync } from "node:fs";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { moveRef, putVersion } from "../src/objects.ts";
import { z } from "zod";
import { expect, test } from "vitest";
import { AgendaQuery, NewCookSchema } from "../src/routes/cooks.ts";

const from = "2026-03-08T05:00:00.000Z";
const until = "2026-03-09T04:00:00.000Z";

test("accepts a local calendar day spanning a spring clock change", () => {
  expect(AgendaQuery.parse({ from, until })).toEqual({ from, until });
});

test.each([
  { from, until: from },
  { from: until, until: from },
  { from: "2026-02-30T00:00:00Z", until },
  { from: "2026-03-08", until },
  { from },
  { until },
])("rejects an invalid agenda interval $from to $until", (query) => {
  expect(AgendaQuery.safeParse(query).success).toBe(false);
});

test("creation also rejects a serving time in year zero", () => {
  expect(NewCookSchema.safeParse({ ref: "apple-pie", serveBy: "0000-12-31T23:59:00.000Z" }).success).toBe(false);
});

test("a query cannot select a different household", () => {
  expect(AgendaQuery.parse({ from, until, namespaceId: "other", householdId: "other" })).toEqual({ from, until });
});

test("a household reads its scheduled Versions, in serving order across a local midnight", async () => {
  const server = await startTestServer();
  try {
    const { db } = await server.freshDatabase();
    const origin = "http://localhost";
    const auth = createAuth({ db, secret: "agenda-test-only-secret-32-characters-long", baseURL: origin });
    const app = createApp({ db, auth, logger: { error: () => undefined } });
    const owner = async (name: string) => {
      const id = await createHousehold(db, name);
      const invite = await createInvite(db, {
        householdId: id,
        role: "owner",
        expiresAt: new Date(Date.now() + 3600000),
      });
      const signed = await app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ name, email: name + "@example.com", password: "a synthetic test passphrase", invite }),
      });
      expect(signed.status).toBe(200);
      return {
        id,
        cookie: signed.headers
          .getSetCookie()
          .map((c) => c.split(";")[0])
          .join("; "),
      };
    };
    const mine = await owner("mine");
    const other = await owner("another");
    const pies = Bundle.parse(
      JSON.parse(readFileSync(new URL("../../../fixtures/recipes/pie-dough.json", import.meta.url), "utf8")),
    );
    const versions = wrapLibrary(buildLibrary([pies])).versions;
    await withNamespace(db, mine.id, async (tx) => {
      for (const product of pies.products ?? [])
        await tx.insert(schema.products).values({ namespaceId: mine.id, id: product.id, body: product });
    });
    const store = async (name: string, version: Version, expected: string | null = null) => {
      const id = versionId(version);
      expect(await putVersion(db, mine.id, id, version)).toMatchObject({ ok: true });
      expect(await moveRef(db, mine.id, { name, expected, target: id })).toMatchObject({ ok: true });
      return id;
    };
    await store("pie-dough", versions.get("pie-dough-easy")!.version);
    const pie = versions.get("apple-pie-pecan-bourbon-caramel")!.version;
    const version = await store("apple-pie", pie);
    const path = "/api/v1/cooks";
    const params = { pies: "2 {pie}" };
    const choose = { syrup: "sorghum" };
    const start = async (serveBy: string) => {
      const res = await app.request(path, {
        method: "POST",
        headers: { Cookie: mine.cookie, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ serveBy, params, choose, ref: "apple-pie" }),
      });
      expect(res.status).toBe(201);
      return z.object({ id: z.string() }).parse(await res.json()).id;
    };
    const view = async (Cookie: string, first = from, end = until) => {
      const res = await app.request(
        path + "?" + new URLSearchParams({ from: first, until: end, namespaceId: mine.id }).toString(),
        { headers: { Cookie } },
      );
      expect(res.status).toBe(200);
      const data: unknown = await res.json();
      return data;
    };
    expect(await view(mine.cookie)).toEqual({ cooks: [] });
    await start(until);
    const evening = await start("2026-03-09T03:59:59.999Z");
    const ids = [await start(from), await start(from)].sort();
    await start("2026-03-08T04:59:59.999Z");
    await store(
      "apple-pie",
      Version.parse({ ...pie, implementation: { ...pie.implementation, name: "Renamed pie" }, parents: [version] }),
      version,
    );
    const expected = {
      cooks: [...ids, evening].map((id) => ({ id, version, params, choose, title: pie.implementation.name })),
    };
    expect(await view(mine.cookie)).toMatchObject(expected);
    expect(await view(other.cookie)).toEqual({ cooks: [] });
    expect(await view(mine.cookie)).toMatchObject(expected);
    const events = await withNamespace(db, mine.id, (tx) => tx.select().from(schema.cookEvents));
    expect(events).toEqual([]);
    const invalid = await app.request(path + "?from=" + until + "&until=" + from, { headers: { Cookie: mine.cookie } });
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({ errors: [{ pointer: "/query/until", code: "custom" }] });
    const repeated = await app.request(path + "?from=" + from + "&from=bad&until=" + until + "&until=bad", {
      headers: { Cookie: mine.cookie },
    });
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toMatchObject(expected);

    const meal = ids[0]!;
    const move = async (cookie: string, body: unknown) =>
      (
        await app.request(path + "/" + meal + "/serve-time", {
          method: "PUT",
          headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      ).status;
    const request = { expected: from, serveBy: until };
    expect(await move(other.cookie, request)).toBe(404);
    expect(await move(mine.cookie, { ...request, version })).toBe(422);
    expect(await move(mine.cookie, { ...request, serveBy: "invalid" })).toBe(422);
    const yearZero = "0000-12-31T23:59:00.000Z";
    expect(await move(mine.cookie, { ...request, serveBy: yearZero })).toBe(422);
    expect(await move(mine.cookie, { ...request, expected: yearZero })).toBe(422);
    expect((await Promise.all([move(mine.cookie, request), move(mine.cookie, request)])).sort()).toEqual([204, 409]);
    expect(await view(mine.cookie)).toMatchObject({ cooks: expected.cooks.slice(1) });
    const later = await view(mine.cookie, until, "2026-03-10T04:00:00.000Z");
    expect(later).toMatchObject({
      cooks: expect.arrayContaining([expect.objectContaining({ ...expected.cooks[0], serveBy: until })]),
    });
    const note = await app.request(path + "/" + meal + "/events", {
      method: "POST",
      headers: { Cookie: mine.cookie, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "note", text: "Started setting up" }),
    });
    expect(note.status).toBe(201);
    expect(await move(mine.cookie, { expected: until, serveBy: from })).toBe(409);
    expect(await view(mine.cookie)).toMatchObject({ cooks: expected.cooks.slice(1) });
  } finally {
    await server.stop();
  }
}, 60000);
