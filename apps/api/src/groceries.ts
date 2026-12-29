// Only the server adds recipe sources. The household clock serializes those
// additions, so an occurrence's ordinal is its stable field name on this row.
import { randomUUID } from "node:crypto";
import { schema, type Transaction } from "@honestonions/db";
import type { Expansion } from "@honestonions/engines/core";
import type { Fields, LockedClock, Op } from "@honestonions/household-sync";
import { parseStrictJson } from "@honestonions/recipe-schema";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { BatchOperations } from "./cook-batches.ts";

// Preserve every literal map key when moving a saved source to another item.
// z.record would silently omit a key named "__proto__".
const stringMap = z.custom<Readonly<Record<string, string>>>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string"),
);

const batchPin = z.strictObject({ cook: z.uuid(), revision: z.uuid() });
type BatchPin = z.infer<typeof batchPin>;
type PinnedBatches = BatchPin & { operations: z.infer<typeof BatchOperations> };

const source = z.strictObject({
  ref: z.string(),
  version: z.string(),
  params: stringMap,
  choose: stringMap,
  batches: batchPin.optional(),
});

/** Each addition pins the Version, parameters, choices and any batch selections that determine its amounts. */
export type GrocerySource = Omit<z.infer<typeof source>, "batches"> & { batches?: PinnedBatches };

/** Keep only the operations drawing this Product per batch. Ordinary ingredients never copy assignments. */
export function sourcesByProduct(entry: GrocerySource, expansion: Expansion) {
  const { batches, ...recipe } = entry;
  if (!batches) return () => recipe;
  const nodes = new Map(expansion.nodes.map((node) => [node.path, node]));
  const byProduct = new Map<string, typeof batches.operations>();
  for (const operation of batches.operations) {
    const inputs = nodes.get(operation.path)?.inputs ?? [];
    const products = inputs.flatMap(({ from }) => {
      const input = nodes.get(from);
      return input?.perBatch && input.node.kind === "input" ? input.node.product : [];
    });
    for (const product of new Set(products)) {
      const selections = byProduct.get(product) ?? [];
      selections.push(operation);
      byProduct.set(product, selections);
    }
  }
  return (product: string): GrocerySource => {
    const operations = byProduct.get(product);
    return operations ? { ...recipe, batches: { ...batches, operations } } : recipe;
  };
}

const kind = "grocery";
const sourceField = (ordinal: number) => `source:${String(ordinal)}`;

const batchField = ({ cook, revision }: BatchPin) => `batches:${cook}:${revision}`;

/** Each occurrence gets its own source. Share the potentially large operation list once per Cook revision
 * on this row, including when an untick absorbs an item that already contains some of the same revisions. */
export function appendSources(previous: readonly GrocerySource[], additions: readonly GrocerySource[]): Fields {
  const fields: Record<string, string> = {};
  const written = new Set(previous.flatMap(({ batches }) => (batches ? batchField(batches) : [])));
  for (const [i, { batches, ...recipe }] of additions.entries()) {
    const name = sourceField(previous.length + i + 1);
    if (!batches) {
      fields[name] = JSON.stringify(recipe);
      continue;
    }
    const { operations, ...pin } = batches;
    fields[name] = JSON.stringify({ ...recipe, batches: pin });
    const key = batchField(pin);
    if (!written.has(key)) {
      fields[key] = JSON.stringify(operations);
      written.add(key);
    }
  }
  return fields;
}

export function decodeGrocery({ id, fields }: { id: string; fields: Fields }) {
  const { product = null, text, checked = false } = fields;
  if ((product !== null && typeof product !== "string") || typeof text !== "string" || typeof checked !== "boolean")
    throw new Error("Invalid grocery item");

  // JSON object key order is immaterial. Visit 2 before 10 and refuse gaps
  // so an append cannot silently replace an earlier addition.
  const count = Object.keys(fields).filter((name) => name.startsWith("source:")).length;
  const entries: GrocerySource[] = [];
  const selections = new Map<string, PinnedBatches>();
  for (let ordinal = 1; ordinal <= count; ordinal++) {
    const entry = fields[sourceField(ordinal)];
    if (typeof entry !== "string") throw new Error("Invalid grocery source");
    const { batches: pin, ...recipe } = source.parse(parseStrictJson(entry));
    if (!pin) {
      entries.push(recipe);
      continue;
    }
    const key = batchField(pin);
    let batches = selections.get(key);
    if (!batches) {
      const encoded = fields[key];
      if (typeof encoded !== "string") throw new Error("Missing grocery batch selections");
      batches = { ...pin, operations: BatchOperations.parse(parseStrictJson(encoded)) };
      selections.set(key, batches);
    }
    entries.push({ ...recipe, batches });
  }
  return { id, product, text, checked, source: entries };
}

/** Live groceries in the original list order, independent of the last edit's sequence number. */
export async function groceries(tx: Transaction, namespaceId: string, ids?: string[]) {
  const rows = schema.householdSyncRows;
  const items = await tx
    .select({ id: rows.rowId, fields: rows.fields, seq: rows.seq })
    .from(rows)
    .where(
      and(
        eq(rows.namespaceId, namespaceId),
        eq(rows.kind, kind),
        eq(rows.deleted, false),
        ids === undefined ? undefined : inArray(rows.rowId, ids),
      ),
    )
    .orderBy(rows.createdAt, rows.rowId);
  return items.map((item) => ({ ...decodeGrocery(item), seq: item.seq }));
}

type GroceryPut = Extract<Op, { type: "put" }> & { readonly kind: typeof kind };

export const putGrocery = (rowId: string, fields: Fields): GroceryPut => ({
  type: "put",
  opId: randomUUID(),
  kind,
  rowId,
  fields,
});

export const deleteGrocery = (rowId: string): Op => ({ type: "delete", opId: randomUUID(), kind, rowId });

/** Apply a validated text/check edit under the clock lock. Web PATCH requires a live item.
 * Device puts can create manual items, and stale edits still acknowledge a delete marker. */
export async function editGrocery(
  tx: Transaction,
  namespaceId: string,
  locked: LockedClock,
  op: GroceryPut,
  origin: "web" | "device",
) {
  const rows = schema.householdSyncRows;
  const [row] = await tx
    .select({ id: rows.rowId, fields: rows.fields, deleted: rows.deleted })
    .from(rows)
    .where(and(eq(rows.namespaceId, namespaceId), eq(rows.kind, kind), eq(rows.rowId, op.rowId)));
  if (origin === "web" && (!row || row.deleted)) return false;
  if (!row && op.fields.text === undefined) return false;

  const item = row && !row.deleted ? decodeGrocery(row) : undefined;
  if (!item || item.product === null) {
    await locked.apply(op);
    return true;
  }
  if (op.fields.text !== undefined) return false;

  // Unticking takes in the other open demand for this Product in list order.
  const others =
    op.fields.checked === false
      ? (await groceries(tx, namespaceId)).filter(
          (other) => other.id !== item.id && other.product === item.product && !other.checked,
        )
      : [];
  const additions = others.flatMap((other) => other.source);
  const fields = { ...op.fields, ...appendSources(item.source, additions) };
  // A lost reply might be retried after a later check and another recipe addition.
  if (await locked.apply({ ...op, fields })) {
    for (const other of others) await locked.apply(deleteGrocery(other.id));
  }
  return true;
}
