import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { readSharedSkus } from "../apps/api/src/shared-sku-registry.ts";
import { referenceId } from "../packages/recipe-schema/src/reference-id.ts";
import { ledgerPath, registry } from "./reference-ids.ts";

const id = referenceId("p", "2222222222");
const other = referenceId("p", "3333333333");
const row = (slug: string, owner = id) => JSON.stringify({ id: owner, slug }) + "\n";
const alias = (name: string) => JSON.stringify({ id, alias: name }) + "\n";
const first = row("stock");

test("allocation retries collisions, including retired IDs, and keeps names reserved", () => {
  const gone = first + JSON.stringify({ id, retired: true }) + "\n";
  let n = 0;
  expect(registry(gone).mint("p", () => (n++ < 10 ? 0 : 1))).toBe(other);
  expect(() => {
    registry(gone).check(id);
  }).toThrow(/retired/);
  expect(() => registry(gone + row("soup"))).toThrow(/Retired/);
  expect(() => registry(gone + row("stock", other))).toThrow(/Reserved/);
  expect(() => registry(first + row("pea"))).toThrow(/Duplicate allocation/);
  expect(() => registry(first + alias("stock"))).toThrow(/Reserved/);
  expect(() => registry(alias("broth"))).toThrow(/Unallocated/);
  expect(() => registry(first, first + row("soup"))).toThrow(/append-only/);
  expect(() => registry(row("different"), first)).toThrow(/append-only/);
  expect(() => {
    registry(first).check(other);
  }).toThrow(/Unissued/);
  expect(() => registry(first).index([{ id, slug: "soup" }])).toThrow(/reservation/);
});

test("the ID, dropped aliases and all prior slugs lead directly to the current slug", () => {
  const resolve = registry(first + alias("broth") + alias("soup") + alias("chicken-stock")).index([
    { id, slug: "chicken-stock", aliases: ["soup", "chicken broth"] },
  ]);
  for (const name of [id, "stock", "broth", "soup"])
    expect(resolve("p", name)).toEqual({ status: 301, canonical: "/p/chicken-stock", id });
  expect(resolve("p", "chicken-stock")).toEqual({ status: 200, canonical: "/p/chicken-stock", id });
  expect(resolve("e", id)).toBeUndefined();
  expect(resolve("t", "stock")).toBeUndefined();
  expect(resolve("p", "chicken broth")).toBeUndefined();
});

function baseFile(path: string) {
  const base = process.env["REFERENCE_BASE"];
  if (!base) return undefined;
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("Invalid CI base revision");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  return git("ls-tree", base, "--", path) ? git("show", base + ":" + path) : undefined;
}

function checkSharedSkus(text: string, previous: string | undefined, hasProduct: (id: string) => boolean) {
  const { packages, retired } = readSharedSkus(text);
  for (const { sku, product } of packages)
    if (!hasProduct(product)) throw new Error("Missing shared Product " + product + " for SKU " + sku);

  if (previous === undefined) return;
  const base = readSharedSkus(previous);
  const active = new Map(packages.map((row) => [row.sku, row]));
  for (const sku of base.retired) if (!retired.has(sku)) throw new Error("Retired SKU must remain reserved " + sku);
  for (const { sku, product, quantity } of base.packages) {
    if (retired.has(sku)) continue;
    const next = active.get(sku);
    if (next?.product !== product || next.quantity !== quantity)
      throw new Error("Keep Product and quantity or retire SKU " + sku);
  }
}

test("shared SKUs require a current Product and keep their identity through alias changes and retirement", () => {
  const row = { sku: "pack", product: id, quantity: "1/2 L", barcodes: ["001"] };
  const file = (packages: (typeof row)[], retired: string[] = []) => JSON.stringify({ packages, retired });
  const initial = file([row]);
  const gone = file([], [row.sku]);
  const exists = (product: string) => product === id || product === other;
  checkSharedSkus(initial, undefined, exists);
  checkSharedSkus(file([{ ...row, barcodes: ["002"] }]), initial, exists);
  checkSharedSkus(gone, initial, () => false);
  expect(() => {
    checkSharedSkus(initial, undefined, () => false);
  }).toThrow(/Missing shared Product/);
  for (const rows of [[], [{ ...row, quantity: "1 L" }], [{ ...row, product: other }]]) {
    expect(() => {
      checkSharedSkus(file(rows), initial, exists);
    }).toThrow(/retire SKU/);
  }
  for (const next of [file([]), initial]) {
    expect(() => {
      checkSharedSkus(next, gone, exists);
    }).toThrow(/reserved/);
  }
});

test("shared records and fixture references use reserved IDs and names, including at integration", () => {
  const ledger = registry(readFileSync(ledgerPath, "utf8"), baseFile(ledgerPath));
  const files = globSync([
    "fixtures/{recipes,history}/*.json",
    "packages/reference-data/**/*.json",
    "packages/techniques/techniques.json",
  ]);
  const records = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const doc = JSON.parse(text) as Record<string, { id: string; slug: string }[]>;
    for (const key of ["products", "equipment_types", "techniques"]) {
      if (file.startsWith("fixtures/history/")) ledger.index(doc[key] ?? []);
      else records.push(...(doc[key] ?? []));
    }
    checkReferences(doc, ledger.check);
  }
  const resolve = ledger.index(records);
  const skus = "apps/api/shared-skus.json";
  checkSharedSkus(readFileSync(skus, "utf8"), baseFile(skus), (product) => resolve("p", product)?.id === product);
  for (const record of records)
    expect(resolve(record.id.startsWith("p-") ? "p" : record.id.startsWith("e-") ? "e" : "t", record.id)?.id).toBe(
      record.id,
    );
});

// Walk only reference-bearing fields. Local names, free text and open metadata are unconstrained.
function checkReferences(doc: unknown, check: (id: string) => void) {
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const one = (v: unknown) => {
    if (typeof v === "string") check(v);
  };
  const each = (v: unknown, visit: (x: unknown) => void) => {
    if (Array.isArray(v)) v.forEach(visit);
    else if (record(v)) Object.values(v).forEach(visit);
  };
  function slot(v: unknown) {
    if (!record(v)) return;
    one(v["type"]);
    each(v["choice"], slot);
  }
  function visit(v: unknown) {
    if (!record(v)) return;
    for (const k of ["base", "product", "technique"]) one(v[k]);
    if (typeof v["of"] === "string") one(v["of"].split(".")[0]);
    for (const k of ["is_a", "satisfies", "raw_products", "tethered_techniques"]) each(v[k], one);
    const equipment = v["equipment"];
    each(equipment, Array.isArray(equipment) ? one : slot);
    each(v["items"], slot);
    for (const k of [
      "products",
      "equipment_types",
      "techniques",
      "stations",
      "storage_conditions",
      "versions",
      "implementations",
      "nodes",
      "params",
      "produces",
      "outputs",
      "storage",
      "out",
      "options",
      "inputs",
      "bind",
    ])
      each(v[k], visit);
    for (const k of ["implementation", "enter", "exit"]) visit(v[k]);
  }
  visit(doc);
}

test("local names and provenance are outside the registry, escaped reference values still count", () => {
  const doc: unknown = JSON.parse(
    String.raw`{"nodes":[{"id":"p-aaaaaaaaaaa","product":"\u0070-22222222222","provenance":{"product":"p-aaaaaaaaaaa"}}]}`,
  );
  const seen: string[] = [];
  checkReferences(doc, (ref) => seen.push(ref));
  expect(seen).toEqual(["p-22222222222"]);
});
