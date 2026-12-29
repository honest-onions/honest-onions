import type { Changes, Op } from "@honestonions/household-sync/client";
import { groceryExchangeSchemas, MAX_GROCERY_OPS } from "@honestonions/household-sync/grocery";
import { parseStrictJson } from "@honestonions/recipe-schema";
import type { Exchange } from "./groceries.ts";
import type { Scope } from "./library.ts";

const syncPath = "/api/v1/grocery/sync";
const wire = groceryExchangeSchemas();
// The API applies this limit to the complete UTF-8 body before parsing JSON.
const maxBodyBytes = 1_048_576;
const encoder = new TextEncoder();

export type GroceryTransport = (
  path: typeof syncPath,
  request: { method: "POST"; headers: { "Content-Type": "application/json" }; body: string },
) => Promise<{ status: number; text(): Promise<string> }>;

export class GrocerySyncError extends Error {
  readonly reason: "rejected" | "access" | "unavailable";

  constructor(reason: GrocerySyncError["reason"]) {
    super("Grocery exchange failed");
    this.reason = reason;
  }
}

function envelope({ account, household }: Scope, cursor: number, ops: readonly Op[]) {
  return { account, household, cursor, ops };
}

/** Use a greedy prefix so appending more edits cannot shorten a lost batch on retry. */
export function groceryBatch(scope: Scope, cursor: number, pending: readonly Op[], offset: number) {
  let bytes = encoder.encode(JSON.stringify(envelope(scope, cursor, []))).length;
  const batch: Op[] = [];
  for (const op of pending.slice(offset, offset + MAX_GROCERY_OPS)) {
    bytes += encoder.encode(JSON.stringify(op)).length + (batch.length ? 1 : 0); // comma
    if (bytes > maxBodyBytes) break;
    batch.push(op);
  }
  if (batch.length === 0 && (offset < pending.length || bytes > maxBodyBytes)) {
    throw new GrocerySyncError("rejected");
  }
  return Object.freeze(batch);
}

/** The caller supplies an authorized transport for the intended server and session. */
export function groceryExchange(send: GroceryTransport): Exchange {
  return async (scope, { cursor, ops }) => {
    const request = wire.request.safeParse(envelope(scope, cursor, ops));
    if (!request.success) throw new GrocerySyncError("rejected");
    const body = JSON.stringify(request.data);
    if (encoder.encode(body).length > maxBodyBytes) throw new GrocerySyncError("rejected");

    try {
      const response = await send(syncPath, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      if (response.status === 413 || response.status === 422) throw new GrocerySyncError("rejected");
      if (response.status === 401 || response.status === 404) throw new GrocerySyncError("access");
      if (response.status !== 200) throw new GrocerySyncError("unavailable");
      // Zod's optional checked flag permits explicit undefined, which JSON cannot contain.
      return wire.changes.parse(parseStrictJson(await response.text())) as Changes;
    } catch (error) {
      if (error instanceof GrocerySyncError) throw error;
      throw new GrocerySyncError("unavailable");
    }
  };
}
