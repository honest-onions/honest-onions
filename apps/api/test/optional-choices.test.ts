import { expect, it } from "vitest";
import { schema, withNamespace } from "@honestonions/db";
import { startTestServer } from "@honestonions/db/testing";
import { localReferenceId, versionId } from "@honestonions/recipe-schema";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";
import { moveRef, putVersion } from "../src/objects.ts";
import { buildLibrary, expand, wrapLibrary } from "@honestonions/engines/core";
import { Implementation } from "@honestonions/recipe-schema";
import { optionalChoices } from "../src/optional-choices.ts";

const input = (id: string, optional = true) => ({
  kind: "input",
  id,
  product: localReferenceId("p", id),
  qty: "1 g",
  optional,
});
const step = (id: string, items: string[] = [], optional = true) => ({
  kind: "op",
  id,
  text: id + " gently",
  technique: localReferenceId("t", "mix"),
  in: items,
  optional,
});
const impl = Implementation.parse({
  id: "pie",
  params: {},
  produces: [{ port: "out", product: localReferenceId("p", "pie") }],
  nodes: [
    input("fruit", false),
    input("nuts"),
    input("seeds"),
    { ...step("heat"), after: ["shared_heat"] },
    { ...step("tray"), after: ["heat"] },
    { ...step("chop", ["nuts"]), after: ["tray"] },
    { ...step("roast", ["nuts"]), after: ["warm"] },
    { ...step("warm"), after: ["preheat"] },
    step("preheat"),
    step("shared_heat"),
    step("fold", ["fruit", "chop"]),
    { ...step("puree", ["fold"]), after: ["warm_jar"] },
    step("warm_jar"),
    { ...step("top", ["fold", "roast"]), after: ["warm_top"] },
    step("warm_top"),
    step("top_again", ["top"]),
    step("shared", ["seeds", "nuts"]),
    { ...step("alone"), after: ["shared_heat"] },
    step("serve", ["fold"], false),
  ],
  outputs: { out: { from: "serve" } },
});
const lib = buildLibrary([
  {
    format: "recipe-graph/1.0",
    products: ["fruit", "nuts", "seeds", "pie"].map((id) => ({
      id: localReferenceId("p", id),
      slug: id,
      name: id.toUpperCase(),
    })),
    implementations: [impl],
  },
]);

it.each([false, true])("groups optional branches before omissions, includeOptional=%s", (includeOptional) => {
  const exp = expand(lib, impl.id, { includeOptional });
  const groups = optionalChoices(exp.decisions, lib);
  expect(groups.get("nuts")).toEqual({ label: "NUTS", group: "nuts" });
  for (const name of ["chop", "fold", "heat", "tray", "roast", "warm", "preheat", "top", "warm_top"])
    expect(groups.get(name)?.group).toBe("nuts");
  for (const name of ["alone", "shared", "seeds", "shared_heat"]) expect(groups.get(name)?.group).toBe(name);
  expect(groups.get("puree")?.group).toBe("puree");
  expect(groups.get("top_again")?.group).toBe("top_again");
  expect(groups.get("warm_jar")?.group).toBe("warm_jar");
  expect(groups.has("serve")).toBe(false);
  expect(groups.has("fruit")).toBe(false);
});
it("respects a parent's selection and keeps different uses separate", () => {
  const decisions = expand(lib, impl.id).decisions;
  const groups = optionalChoices(
    ["a/", "b/"].flatMap((prefix) =>
      decisions.map((d) => ({
        ...d,
        path: prefix + d.path,
        by: prefix === "b/" && d.path === "chop" ? ("parent" as const) : d.by,
      })),
    ),
    lib,
  );
  expect(groups.get("a/chop")?.group).toBe("a/nuts");
  expect(groups.get("a/nuts")?.label).toBe("NUTS (a)");
  expect(groups.get("b/nuts")?.label).toBe("NUTS (b)");
  expect(groups.get("b/chop")?.group).toBe("b/chop");
  expect(groups.get("b/fold")?.group).toBe("b/fold");
});

it("serves actual omissions and purchases at the recipe view endpoint", async () => {
  const server = await startTestServer();
  try {
    const { db } = await server.freshDatabase();
    const origin = "http://localhost";
    const auth = createAuth({ db, baseURL: origin, secret: "optional-choices-local-test-only-12345678" });
    const app = createApp({ db, auth, logger: { error: () => undefined } });
    const namespaceId = await createHousehold(db, "Bakers");
    const invite = await createInvite(db, {
      householdId: namespaceId,
      role: "owner",
      expiresAt: new Date(Date.now() + 3600000),
    });
    const signed = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({
        name: "Baker",
        email: "baker@example.com",
        password: "a synthetic test passphrase",
        invite,
      }),
    });
    expect(signed.status).toBe(200);
    const Cookie = signed.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    await withNamespace(db, namespaceId, async (tx) => {
      for (const product of lib.products.values())
        await tx.insert(schema.products).values({ namespaceId, id: product.id, body: product });
    });
    const version = wrapLibrary(lib).versions.get("pie")!.version;
    const id = versionId(version);
    expect(await putVersion(db, namespaceId, id, version)).toEqual({ ok: true, id });
    expect(await moveRef(db, namespaceId, { name: "pie", expected: null, target: id })).toMatchObject({ ok: true });
    const view = async (query: string) => {
      const response = await app.request("/api/v1/recipes/pie/view" + query, { headers: { Cookie } });
      expect(response.status).toBe(200);
      const result: unknown = await response.json();
      return result;
    };
    const plain = await view("");
    expect(plain).toMatchObject({
      choices: expect.arrayContaining([
        expect.objectContaining({ path: "chop", optional: { group: "nuts", label: "chop gently" } }),
      ]),
      optionalShopping: expect.arrayContaining([{ path: "nuts", name: "NUTS" }]),
    });
    const query = new URLSearchParams();
    for (const [path, entry] of optionalChoices(expand(lib, impl.id).decisions, lib))
      if (entry.group === "nuts") query.append("choose", path + "=include");
    expect(await view("?" + query.toString())).toMatchObject({
      shopping: expect.arrayContaining([expect.objectContaining({ product: localReferenceId("p", "nuts") })]),
      optionalShopping: [{ path: "seeds", name: "SEEDS" }],
    });
  } finally {
    await server.stop();
  }
}, 60000);
