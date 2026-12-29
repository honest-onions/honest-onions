import { runDueJobs, schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { privateProductId } from "@honestonions/recipe-schema";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { EXAMPLE_BUNDLE } from "../../../packages/conversion/src/example.ts";
import { conversionTasks, queueConversion } from "../src/conversion.ts";
import { createHousehold } from "../src/household.ts";
import { listRefs } from "../src/objects.ts";
import { createPageImports } from "../src/page-import.ts";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

const header = "Garlic Troast";
const pages = [
  {
    page: 12,
    header,
    ingredients: [
      { text: "? SLICES-SCAN", quantity: "unreadable" },
      { text: "1 tablespoon butter, softened", quantity: "readable" },
    ],
    steps: ["Heat oven to 40 F."],
  },
  {
    page: 14,
    header,
    ingredients: [{ text: "1 clove garlic, minced", quantity: "readable" }],
    steps: ["Mix, spread and bake."],
  },
];

const lines = [
  { pageId: "12", line: 1, text: "Garlic Toast" },
  { pageId: "12", line: 2, text: "day-old bread", amount: "2 {slice}" },
  { pageId: "12", line: 3, text: "1 tablespoon butter, softened" },
  { pageId: "12", line: 4, text: "Heat oven to 400 F." },
  { pageId: "14", line: 1, text: "1 clove garlic, minced" },
  { pageId: "14", line: 2, text: "Mix, spread and bake." },
];

async function setup() {
  const database = await server.freshDatabase();
  const { db } = database;
  const namespaceId = await createHousehold(db, "mine");
  const scope = { namespaceId, importId: crypto.randomUUID() };
  const request = { ...scope, kind: "pdf", retrieved: "2026-12-20" };
  const stored = () =>
    withNamespace(db, namespaceId, async (tx) => ({
      imports: await tx.select().from(schema.imports),
      products: await tx.select().from(schema.products),
      sources: await tx.select().from(schema.sources),
      versions: await tx.select().from(schema.objects),
      conversions: await tx.select().from(schema.conversions),
    }));
  return { database, db, scope, request, stored, ...createPageImports(db) };
}

test("a private PDF becomes a reviewed L0 before the cook explicitly requests conversion", async () => {
  const { database, db, scope, request, stored, capture, review, accept } = await setup();
  const { namespaceId } = scope;
  expect(await capture(request, () => Promise.resolve({ pages }))).toBe("done");
  expect(await stored()).toMatchObject({
    imports: [{ status: "running", imported: 0, recipes: [] }],
    products: [],
    sources: [],
    versions: [],
    conversions: [],
  });
  expect(await review(scope)).toEqual([
    {
      id: "12",
      lines: [
        { source: header, text: header },
        { source: "? SLICES-SCAN", text: null, amount: null },
        { source: lines[2]!.text, text: lines[2]!.text },
        { source: "Heat oven to 40 F.", text: "Heat oven to 40 F." },
      ],
    },
    {
      id: "14",
      lines: [
        { source: lines[4]!.text, text: lines[4]!.text },
        { source: lines[5]!.text, text: lines[5]!.text },
      ],
    },
  ]);
  const other = { ...scope, namespaceId: await createHousehold(db, "other") };
  expect(await review(other)).toBeUndefined();
  await expect(accept(other, lines)).rejects.toThrow("page review could not be saved");
  const added = await accept(scope, lines);
  expect(added).toEqual({ ref: "garlic-toast", title: "Garlic Toast" });
  expect(await review(scope)).toBeUndefined();
  expect(await listRefs(db, other.namespaceId)).toEqual([]);
  const { sources, imports, versions, conversions } = await stored();
  expect(imports).toMatchObject([{ status: "done", total: 1, imported: 1, recipes: [added], archive: null }]);
  expect(sources).toMatchObject([
    {
      id: "src-garlic-toast",
      body: {
        source: { license_status: "private-source", via: "cookbook pdf", capture: { pages }, reviewed: lines },
        ingredients: ["2 {slice} day-old bread", lines[2]!.text, lines[4]!.text],
        directions: [lines[3]!.text, lines[5]!.text],
      },
    },
  ]);
  expect(sources[0]?.body).not.toHaveProperty("source.url");
  expect(versions).toMatchObject([
    {
      body: {
        parents: [],
        implementation: {
          maturity: "L0",
          raw_ingredients: ["2 {slice} day-old bread", lines[2]!.text, lines[4]!.text],
          nodes: [{ text: lines[3]!.text }, { text: lines[5]!.text }],
          provenance: { status: "private-source", hadPrimarySource: [{ ref: "src-garlic-toast" }] },
        },
      },
    },
  ]);
  expect(JSON.stringify(versions)).not.toContain("SLICES-SCAN");
  expect(conversions).toEqual([]);

  await queueConversion(db, namespaceId, { ref: added.ref, model: "fake:small" });
  const prompts: string[] = [];
  await runDueJobs(
    database.migratorUrl,
    conversionTasks(db, {
      complete: () => (messages) => {
        prompts.push(JSON.stringify(messages));
        return Promise.resolve({ text: prompts.length === 1 ? "{}" : JSON.stringify(EXAMPLE_BUNDLE), costUsd: 0 });
      },
    }),
  );
  expect(prompts[0]).toContain("2 {slice} day-old bread");
  expect(prompts[0]).toContain("Heat oven to 400 F.");
  expect(prompts.join("")).not.toContain("SLICES-SCAN");
  expect((await stored()).conversions).toMatchObject([{ status: "done" }]);
  expect(await listRefs(db, namespaceId)).toMatchObject([
    {
      ref: { name: "draft/garlic-toast" },
      version: { parents: [versions[0]!.id], implementation: { maturity: "L2" } },
    },
    { ref: { name: "garlic-toast" }, version: { implementation: { maturity: "L0" } } },
  ]);
});

test("the server binds every submitted line to its page, role and uncertainty", async () => {
  const { scope, request, capture, accept, stored } = await setup();
  await capture(request, () => Promise.resolve({ pages }));
  const before = await stored();
  const replace = (index: number, patch: object) =>
    lines.map((line, i) => (i === index ? { ...line, ...patch } : line));
  for (const bad of [
    lines.slice(1),
    [...lines, lines[0]],
    [...lines].reverse(),
    replace(4, { pageId: "12" }),
    replace(5, { line: 1 }),
    replace(1, { amount: undefined }),
    replace(1, { amount: "2/4 g" }),
    replace(1, { text: " " }),
    replace(3, { amount: "1 g" }),
    replace(3, { text: "one\ntwo" }),
    replace(0, { role: "ingredient" }),
    replace(4, { text: "\u0000" }),
  ]) {
    await expect(accept(scope, bad)).rejects.toThrow("page review could not be saved");
  }
  expect(await stored()).toEqual(before);
});

test("racing captures and accepts create one photo import and retries cannot replace its review", async () => {
  const { db, scope, request, capture, accept, stored } = await setup();
  const photo = { ...request, kind: "photo" };
  const provider = vi.fn(() => Promise.resolve({ pages: [pages[0]] }));
  const other = createPageImports(db);
  expect(await Promise.all([capture(photo, provider), other.capture(photo, provider)])).toEqual(["done", "done"]);
  const edits = lines.slice(0, 4);
  const first = await Promise.all([accept(scope, edits), other.accept(scope, edits)]);
  expect(first[0]).toEqual(first[1]);
  const replay = [{ ...edits[0], amount: undefined }, ...edits.slice(1)];
  await expect(other.accept(scope, replay)).resolves.toEqual(first[0]);
  expect(await other.capture(photo, provider)).toBe("done");
  expect(provider).toHaveBeenCalledOnce();
  await expect(other.accept(scope, [{ ...lines[0], text: "Another" }, ...edits.slice(1)])).rejects.toThrow();
  const saved = await stored();
  expect(saved.versions).toHaveLength(1);
  expect(saved.sources).toMatchObject([{ body: { source: { via: "cookbook photo" } } }]);
});

test("failed preparation and interrupted acceptance are retryable without exposing diagnostics or losing edits", async () => {
  const { database, db, scope, request, capture, accept, review, stored } = await setup();
  expect(await capture(request, () => Promise.reject(new Error("SLICES-SCAN")))).toBe("provider-failed");
  expect((await stored()).imports).toEqual([]);
  expect(await capture(request, () => Promise.resolve({ pages }))).toBe("done");
  const pending = await review(scope);
  // A Product renamed during review retains its id and the next slug as an alias.
  const body = { id: privateProductId("garlic-toast"), slug: "renamed", name: "Renamed", aliases: ["garlic-toast-2"] };
  await withNamespace(db, scope.namespaceId, (tx) =>
    tx.insert(schema.products).values({ namespaceId: scope.namespaceId, id: body.id, body }),
  );
  await database.migrator.query("alter table imports add constraint pending_only check (status <> 'done')");
  const before = await stored();
  await expect(accept(scope, lines)).rejects.toThrow("page review could not be saved");
  expect(await stored()).toEqual(before);
  expect(await review(scope)).toEqual(pending);
  await database.migrator.query("alter table imports drop constraint pending_only");
  expect(await accept(scope, lines)).toEqual({ ref: "garlic-toast-3", title: "Garlic Toast" });
});

test("simultaneous reviews with the same corrected title allocate distinct household refs", async () => {
  const { scope, request, capture, accept } = await setup();
  const other = { ...scope, importId: crypto.randomUUID() };
  const provider = () => Promise.resolve({ pages });
  await capture(request, provider);
  await capture({ ...request, ...other }, provider);
  const accepted = await Promise.all([accept(scope, lines), accept(other, lines)]);
  expect(accepted.map(({ ref }) => ref).sort()).toEqual(["garlic-toast", "garlic-toast-2"]);
});
