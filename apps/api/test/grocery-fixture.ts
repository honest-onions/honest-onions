import { schema, withNamespace } from "@honestonions/db";
import type { TestDatabase } from "@honestonions/db/testing";
import { buildLibrary, wrapLibrary } from "@honestonions/engines/core";
import { localReferenceId, Bundle, type Product, Version, versionId } from "@honestonions/recipe-schema";
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { moveRef, putVersion } from "../src/objects.ts";

export { startTestServer, type TestServer } from "@honestonions/db/testing";

const ORIGIN = "http://localhost";
const DOUGH = "pie-dough-easy";
const PIE = "apple-pie-pecan-bourbon-caramel";

const pies = Bundle.parse(
  JSON.parse(readFileSync(new URL("../../../fixtures/recipes/pie-dough.json", import.meta.url), "utf8")),
);
const library = buildLibrary([pies]);
const wrapped = wrapLibrary(library).versions;
const versionOf = (id: string) => {
  const found = wrapped.get(id);
  if (found === undefined) throw new Error(`no fixture Version of ${id}`);
  return found.version;
};

export { DOUGH, PIE, pies, library, versionOf };

export interface Item {
  id: string;
  product: string | null;
  text: string;
  checked: boolean;
  totals: string[];
  unquantified: string[];
  recipes: string[];
}

/** A fresh database with two households; the first holds the apple pie, its dough, an L0 recipe, and their Products. */
export async function groceryHouseholds(database: TestDatabase, extraProducts: readonly Product[] = []) {
  const auth = createAuth({ db: database.db, secret: "test-secret-that-is-at-least-32-characters", baseURL: ORIGIN });
  const app = createApp({ logger: { error: () => undefined }, auth, db: database.db });
  const signUp = async (name: string, household?: string) => {
    const id = household ?? (await createHousehold(database.db, name));
    const expiresAt = new Date(Date.now() + 3_600_000);
    const invite = await createInvite(database.db, { expiresAt, householdId: id, role: household ? "cook" : "owner" });
    const res = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ name, email: `${name}@example.com`, password: "correct horse battery", invite }),
    });
    expect(res.status).toBe(200);
    const session = res.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
    const { user } = (await res.json()) as { user: { id: string } };
    return { id, session, scope: { account: user.id, household: id } };
  };
  const mine = await signUp("mine");
  const theirs = await signUp("theirs");
  const store = async (ref: string, version: Version) => {
    const id = versionId(version);
    await putVersion(database.db, mine.id, id, version);
    expect(await moveRef(database.db, mine.id, { name: ref, expected: null, target: id })).toMatchObject({ ok: true });
  };
  await withNamespace(database.db, mine.id, async (tx) => {
    for (const product of [...(pies.products ?? []), ...extraProducts])
      await tx.insert(schema.products).values({ namespaceId: mine.id, id: product.id, body: product });
  });
  await store("pie-dough", versionOf(DOUGH));
  await store("apple-pie", versionOf(PIE));
  await store(
    "toast",
    Version.parse({
      format: pies.format,
      implementation: {
        id: "toast-l0",
        name: "Toast",
        maturity: "L0",
        raw_ingredients: ["2 slices bread"],
        produces: [{ port: "out", product: localReferenceId("p", "toast") }],
        params: {},
        nodes: [{ id: "step-1", kind: "op", technique: localReferenceId("t", "step"), text: "Toast the bread." }],
        outputs: { out: { from: "step-1" } },
      },
      parents: [],
      lock: {},
    }),
  );
  const send = (method: string, path: string, body?: unknown, session = mine.session) =>
    app.request(`/api/v1${path}`, {
      method,
      headers: { Cookie: session, Origin: ORIGIN, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const items = async (session = mine.session) => {
    const res = await send("GET", "/grocery", undefined, session);
    expect(res.status).toBe(200);
    return ((await res.json()) as { items: Item[] }).items;
  };
  const addRecipe = async (ref: string, body: object = {}) => {
    const res = await send("POST", "/grocery/from-recipe", { ref, ...body });
    expect(res.status).toBe(201);
    return ((await res.json()) as { ids: string[] }).ids;
  };
  const addText = async (text: string) => {
    const res = await send("POST", "/grocery", { text });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  return { app, mine, theirs, signUp, send, items, addRecipe, addText, store, db: database.db };
}
