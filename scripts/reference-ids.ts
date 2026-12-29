import { randomInt } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import {
  EquipmentTypeId,
  ProductId,
  TechniqueId,
  ReferenceSlug,
  referenceId,
  referenceAlphabet,
  type ReferenceKind,
} from "../packages/recipe-schema/src/reference-id.ts";

export const ledgerPath = "registry/reference-ids.jsonl";
const kinds = { p: ProductId, e: EquipmentTypeId, t: TechniqueId };
type RecordNames = { id: string; slug: string; aliases?: readonly string[]; synonyms?: readonly string[] };

function kindOf(id: string) {
  const kind = id[0];
  if (kind !== "p" && kind !== "e" && kind !== "t") throw new Error("Expected a p, e or t reference ID");
  kinds[kind].parse(id);
  return kind;
}

/** Replay reservations in order. A removed alias remains a name of its original record. */
export function registry(text: string, previous = "") {
  if (!text.startsWith(previous)) throw new Error("Reference allocations are append-only");
  if (text && !text.endsWith("\n")) throw new Error("Missing final newline");
  const names = new Map<string, string>();
  const ids = new Set<string>();
  const retired = new Set<string>();
  for (const line of text.split("\n").slice(0, -1)) {
    const row: unknown = JSON.parse(line);
    if (
      !row ||
      typeof row !== "object" ||
      !("id" in row) ||
      typeof row.id !== "string" ||
      Object.keys(row).length !== 2
    )
      throw new Error("Invalid ledger row");
    const { id } = row;
    const kind = kindOf(id);
    if (retired.has(id)) throw new Error("Retired ID " + id);
    if ("retired" in row && row.retired === true && ids.has(id)) {
      retired.add(id);
      continue;
    }
    if ("slug" in row && ids.has(id)) throw new Error("Duplicate allocation " + id);
    if ("alias" in row && !ids.has(id)) throw new Error("Unallocated alias target " + id);
    const name = "alias" in row ? row.alias : "slug" in row ? row.slug : undefined;
    const key = kind + "/" + ReferenceSlug.parse(name);
    if (names.has(key)) throw new Error("Reserved name " + key);
    names.set(key, id);
    ids.add(id);
  }

  function check(id: string) {
    if (!ids.has(id) || retired.has(id)) throw new Error("Unissued or retired reference " + id);
  }
  function index(records: readonly RecordNames[]) {
    const current = new Map<string, string>();
    for (const r of records) {
      check(r.id);
      const kind = kindOf(r.id);
      if (current.has(r.id)) throw new Error("Duplicate record " + r.id);
      current.set(r.id, ReferenceSlug.parse(r.slug));
      for (const name of [r.slug, ...(r.aliases ?? []), ...(r.synonyms ?? [])]) {
        if (ReferenceSlug.safeParse(name).success && names.get(kind + "/" + name) !== r.id)
          throw new Error("Missing or conflicting reservation for " + name + " on " + r.id);
      }
    }
    return (kind: ReferenceKind, name: string) => {
      const id = names.get(kind + "/" + name) ?? name;
      const slug = current.get(id);
      if (!slug || kindOf(id) !== kind) return undefined;
      return { id, status: name === slug ? 200 : 301, canonical: "/" + kind + "/" + slug };
    };
  }
  function mint(kind: ReferenceKind, sample = () => randomInt(referenceAlphabet.length)) {
    for (;;) {
      const id = referenceId(kind, Array.from({ length: 10 }, () => referenceAlphabet[sample()]).join(""));
      if (!ids.has(id)) return id;
    }
  }
  return { check, index, mint };
}

if (import.meta.main) {
  const [kind, slug, extra] = process.argv.slice(2);
  if ((kind !== "p" && kind !== "t" && kind !== "e") || extra !== undefined)
    throw new Error("Usage: pnpm reference-id <p|t|e> <slug>");
  const text = readFileSync(ledgerPath, "utf8");
  const row = JSON.stringify({ id: registry(text).mint(kind), slug: ReferenceSlug.parse(slug) }) + "\n";
  registry(text + row, text);
  appendFileSync(ledgerPath, row);
  process.stdout.write(row);
}
