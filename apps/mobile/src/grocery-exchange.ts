import type { Changes, Op } from "@honestonions/household-sync/client";
import { groceryExchangeSchemas, MAX_GROCERY_OPS } from "@honestonions/household-sync/grocery";
import { parseStrictJson } from "@honestonions/recipe-schema";
import { z } from "zod";
import type { Exchange, GroceryRequest } from "./groceries.ts";
import type { Scope } from "./library.ts";

const syncPath = "/api/v1/grocery/sync";
const wire = groceryExchangeSchemas();
// The API applies this limit to the complete UTF-8 body before parsing JSON.
const maxBodyBytes = 1_048_576;
const encoder = new TextEncoder();

type GroceryResponse = { status: number; text(): Promise<string> };

export type GroceryTransport = (
  path: typeof syncPath,
  request: { method: "POST"; headers: { "Content-Type": "application/json" }; body: string },
) => Promise<GroceryResponse>;

export class GrocerySyncError extends Error {
  readonly reason: "rejected" | "access" | "unavailable";

  constructor(reason: GrocerySyncError["reason"]) {
    super("Grocery exchange failed");
    this.reason = reason;
  }
}

// The route reports the first refused put with one custom issue. Only a
// text-only put can identify a rename without also discarding a checkmark.
const refusedPut = z.strictObject({
  type: z.literal("https://honestonions.org/problems/validation-failed"),
  status: z.literal(422),
  title: z.string(),
  instance: z.templateLiteral(["urn:uuid:", z.uuid()]),
  errors: z.tuple([z.strictObject({ pointer: z.string(), code: z.literal("custom") })]),
});

// A pointer is relative to one request. Keep its meaning private and never
// apply a thrown error to another account, another batch or even a retry.
const refusals = new WeakMap<GroceryRequest, { scope: Scope; error: GrocerySyncError; op: Op }>();

export function rejectedRename(scope: Scope, request: GroceryRequest, error: unknown) {
  const refusal = refusals.get(request);
  return refusal?.scope === scope && refusal.error === error ? refusal.op : undefined;
}

async function rejection(scope: Scope, request: GroceryRequest, response: GroceryResponse) {
  const error = new GrocerySyncError("rejected");
  try {
    const { errors } = refusedPut.parse(parseStrictJson(await response.text()));
    const op = request.ops.find((_, i) => errors[0].pointer === `/body/ops/${i}/fields`);
    if (op?.type === "put" && typeof op.fields.text === "string" && !Object.hasOwn(op.fields, "checked")) {
      refusals.set(request, { scope, error, op });
    }
  } catch {
    // An unreadable 422 still rejects the batch but identifies no edit.
  }
  return error;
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
  return async (scope, request) => {
    const outgoing = wire.request.safeParse(envelope(scope, request.cursor, request.ops));
    if (!outgoing.success) throw new GrocerySyncError("rejected");
    const body = JSON.stringify(outgoing.data);
    if (encoder.encode(body).length > maxBodyBytes) throw new GrocerySyncError("rejected");

    try {
      const response = await send(syncPath, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      if (response.status === 422) throw await rejection(scope, request, response);
      if (response.status === 413) throw new GrocerySyncError("rejected");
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
