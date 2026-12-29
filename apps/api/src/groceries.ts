// Only the server adds recipe sources. The household clock serializes those
// additions, so an occurrence's ordinal is its stable field name on this row.
import { randomUUID } from "node:crypto";
import { schema, type Transaction } from "@honestonions/db";
import type { Fields, LockedClock, Op } from "@honestonions/household-sync";
import { parseStrictJson } from "@honestonions/recipe-schema";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

// Preserve every literal map key when moving a saved source to another item.
// z.record would silently omit a key named "__proto__".
const stringMap = z.custom<Readonly<Record<string, string>>>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string"),
);

const source = z.strictObject({
  ref: z.string(),
  version: z.string(),
  params: stringMap,
  choose: stringMap,
});

/** Each addition pins the Version, parameters and choices that determine its amounts. */
export type GrocerySource = z.infer<typeof source>;

const kind = "grocery";
const sourceField = (ordinal: number) => `source:${String(ordinal)}`;

/** Append only the new occurrences. Do not overwrite the row's previous fields. */
export function appendSources(offset: number, additions: readonly GrocerySource[]): Fields {
  return Object.fromEntries(additions.map((entry, i) => [sourceField(offset + i + 1), JSON.stringify(entry)]));
}

export function decodeGrocery({ id, fields }: { id: string; fields: Fields }) {
  const { product = null, text, checked = false } = fields;
  if ((product !== null && typeof product !== "string") || typeof text !== "string" || typeof checked !== "boolean")
    throw new Error("Invalid grocery item");

  // JSON object key order is immaterial. Visit 2 before 10 and refuse gaps
  // so an append cannot silently replace an earlier addition.
  const count = Object.keys(fields).filter((name) => name.startsWith("source:")).length;
  const entries: GrocerySource[] = [];
  for (let ordinal = 1; ordinal <= count; ordinal++) {
    const entry = fields[sourceField(ordinal)];
    if (typeof entry !== "string") throw new Error("Invalid grocery source");
    entries.push(source.parse(parseStrictJson(entry)));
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
  const fields = { ...op.fields, ...appendSources(item.source.length, additions) };
  // A lost reply might be retried after a later check and another recipe addition.
  if (await locked.apply({ ...op, fields })) {
    for (const other of others) await locked.apply(deleteGrocery(other.id));
  }
  return true;
}
