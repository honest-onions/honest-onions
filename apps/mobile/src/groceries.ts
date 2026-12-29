import {
  applyOp,
  edit,
  emptyReplica,
  receive,
  rowKey,
  view,
  type Changes,
  type Op,
  type Replica,
  type Row,
} from "@honestonions/household-sync/client";
import { parseStrictJson } from "@honestonions/recipe-schema";
import { z } from "zod";
import { groceryBatch, GrocerySyncError, rejectedRename } from "./grocery-exchange.ts";
import type { Device, Library, Scope } from "./library.ts";

export type GroceryRequest = Readonly<{ cursor: number; ops: readonly Op[] }>;
export type Exchange = (scope: Scope, request: GroceryRequest) => Promise<Changes>;

interface RenameReview {
  readonly editNumber: number;
  readonly itemNumber: number | undefined;
  discard(): boolean;
}

// Postgres stores UUIDs in lowercase and rejects NUL in text and jsonb.
const uuid = z.guid().toLowerCase();
const text = z.string().refine((s) => s.isWellFormed() && !s.includes("\0"));
// Reject a key that z.record would silently drop.
const fields = z
  .unknown()
  .refine((value) => typeof value === "object" && value !== null && !Object.hasOwn(value, "__proto__"))
  .pipe(z.record(text, z.union([text, z.boolean(), z.null()])))
  .readonly();
const target = { kind: z.literal("grocery"), rowId: uuid, opId: uuid };
const operation = z
  .discriminatedUnion("type", [
    z.strictObject({ ...target, type: z.literal("put"), fields }),
    z.strictObject({ ...target, type: z.literal("delete") }),
  ])
  .readonly();
// The cursor covers every kind in the household, even though only groceries are editable here.
const row = z
  .strictObject({ kind: text, rowId: uuid, fields, deleted: z.boolean() })
  .refine((r) => !r.deleted || Object.keys(r.fields).length === 0)
  .readonly();
// The clock and row sequences are Postgres integers.
const changes = z.strictObject({ cursor: z.int32().nonnegative(), rows: z.array(row) });
const snapshot = changes.extend({ key: z.string(), pending: z.array(operation) });

function check(valid: boolean) {
  if (!valid) throw new Error("Invalid household replica");
}

function indexRows({ cursor, rows }: Changes, previous = 0) {
  const delta = cursor - previous;
  check(rows.length <= delta && (delta === 0 || rows.length > 0));
  const indexed = new Map(rows.map((r) => [rowKey(r.kind, r.rowId), r]));
  check(indexed.size === rows.length);
  return indexed;
}

function checkReply(before: Replica, sent: readonly Op[], result: Changes) {
  const updated = indexRows(result, before.cursor);
  // Replay the sent batch on confirmed rows. Edits made in flight stay queued.
  const expected = new Map(before.confirmed);
  const putCounts = new Map<string, number>();
  for (const op of sent) {
    const id = rowKey(op.kind, op.rowId);
    const prior = expected.get(id);
    if (prior?.deleted) continue;
    check(updated.has(id));
    expected.set(id, applyOp(prior, op));
    if (op.type === "put") putCounts.set(id, (putCounts.get(id) ?? 0) + 1);
  }

  // Every returned row costs at least one sequence number. One delete can
  // beat any number of edits. A live row needs one number per distinct put,
  // including retries whose first commit is still ahead of our cursor.
  let minimumChanges = updated.size;
  for (const [id, after] of updated) {
    // A confirmed delete marker never gets a newer sequence number.
    check(!before.confirmed.get(id)?.deleted);
    const known = expected.get(id);
    if (!known || after.deleted) continue;
    const names = Object.keys(known.fields);
    check(!known.deleted && names.every((name) => Object.hasOwn(after.fields, name)));
    const count = putCounts.get(id);
    if (count === undefined) continue;
    minimumChanges += count - 1;
    // The server can return different values if another write also fits.
    const rewritten =
      names.length !== Object.keys(after.fields).length ||
      names.some((name) => known.fields[name] !== after.fields[name]);
    if (rewritten) minimumChanges++;
  }
  check(minimumChanges <= result.cursor - before.cursor);
}

// Keep only row IDs and affected field names in this session. The reply
// reveals the final values, not who changed them or any intermediate writes.
function lostEdits(start: Replica, sent: ReadonlyMap<string, Row>, next: Replica) {
  const deleted = new Set<string>();
  const overwritten = new Map<string, Set<string>>();
  for (const [id, local] of sent) {
    const remote = next.confirmed.get(id);
    if (local.deleted || !remote || start.confirmed.get(id)?.deleted) continue;
    if (remote.deleted) {
      deleted.add(local.rowId);
      continue;
    }
    const changed = Object.keys(local.fields).filter((name) => local.fields[name] !== remote.fields[name]);
    if (changed.length > 0) overwritten.set(local.rowId, new Set(changed));
  }
  // A new delete marker also defeats edits made during the exchange.
  // Their next push will see the marker locally and get no new row.
  for (const op of next.pending) {
    if (op.type !== "put") continue;
    const id = rowKey(op.kind, op.rowId);
    if (next.confirmed.get(id)?.deleted && !start.confirmed.get(id)?.deleted && !sent.get(id)?.deleted) {
      deleted.add(op.rowId);
    }
  }
  return { deleted, overwritten };
}

function supersede(conflicts: ReturnType<typeof lostEdits>, op: Op) {
  if (op.type === "delete") {
    conflicts.deleted.delete(op.rowId);
    conflicts.overwritten.delete(op.rowId);
    return;
  }
  const names = conflicts.overwritten.get(op.rowId);
  if (!names) return;
  for (const name of Object.keys(op.fields)) names.delete(name);
  if (names.size === 0) conflicts.overwritten.delete(op.rowId);
}

function restore(key: string, saved: string | undefined): Replica {
  if (saved === undefined) return emptyReplica;
  const data = snapshot.parse(parseStrictJson(saved));
  check(data.key === key);
  check(new Set(data.pending.map((op) => op.opId)).size === data.pending.length);
  return { cursor: data.cursor, confirmed: indexRows(data), pending: data.pending };
}

// Recipe keys are serialized pairs and always start with "[". Keep each replica
// in its own row so refreshing a library cannot overwrite unsent operations.
const groceryKey = (key: string) => `groceries:${key}`;

/** Check the stored queue even if the signed-out session never opened its list. */
export function eraseGroceries(cache: Device["cache"], scopeKey: string) {
  const key = groceryKey(scopeKey);
  const saved = cache.get(key);
  if (saved === undefined) return;
  if (restore(key, saved).pending.length > 0) {
    throw new Error("Unsent grocery edits retained. Reopen this account and household to sync them.");
  }
  cache.delete(key);
}

/** One grocery queue per signed-in library. A damaged queue must not be replaced by an empty one. */
export function groceryList(session: Pick<Library, "scope" | "active">, cache: Device["cache"], scopeKey: string) {
  const key = groceryKey(scopeKey);
  let replica: Replica | undefined;
  let conflicts: ReturnType<typeof lostEdits> | undefined;
  let failure: GrocerySyncError["reason"] | undefined;
  let review: RenameReview | undefined;
  let syncing = false;

  function current(): Replica {
    if (!session.active) throw new Error("Signed out");
    replica ??= restore(key, cache.get(key));
    return replica;
  }

  function commit(next: Replica) {
    const saved = { key, cursor: next.cursor, rows: [...next.confirmed.values()], pending: next.pending };
    cache.set(key, JSON.stringify(saved));
    replica = next;
  }

  function offerDiscard(op: Op) {
    if (!session.active) return;
    const { confirmed, pending } = current();
    const row = confirmed.get(rowKey(op.kind, op.rowId));
    const index = pending.indexOf(op);
    // Never mistake an add for a rename. An earlier delete or rename of
    // this item also contradicts a refusal at this position.
    if (!row || row.deleted || typeof row.fields.text !== "string" || index < 0) return;
    for (const prior of pending.slice(0, index)) {
      if (prior.rowId === op.rowId && (prior.type === "delete" || Object.hasOwn(prior.fields, "text"))) return;
    }

    const offer: RenameReview = Object.freeze({
      editNumber: index + 1,
      get itemNumber() {
        if (!session.active || review !== offer) return undefined;
        const position = view(current(), "grocery").findIndex((item) => item.rowId === op.rowId);
        return position < 0 ? undefined : position + 1;
      },
      discard() {
        if (!session.active || syncing || review !== offer) return false;
        const before = current();
        if (before.pending[index] !== op) return false;
        commit({ ...before, pending: before.pending.filter((edit) => edit !== op) });
        review = undefined;
        failure = undefined;
        return true;
      },
    });
    review = offer;
  }

  return {
    get items() {
      return session.active ? view(current(), "grocery") : [];
    },
    get queued() {
      return session.active ? current().pending.length : 0;
    },
    get syncFailure() {
      return session.active ? failure : undefined;
    },
    get rejectedRename() {
      return session.active ? review : undefined;
    },
    get conflicts() {
      if (!session.active || !conflicts) return { deleted: 0, overwritten: new Set<string>() };
      return { deleted: conflicts.deleted.size, overwritten: new Set(conflicts.overwritten.keys()) };
    },
    edit(op: Op) {
      const before = current();
      const change = operation.parse(op);
      check(!before.pending.some((pending) => pending.opId === change.opId));
      commit(edit(before, change));
      if (conflicts) supersede(conflicts, change);
    },
    async sync(exchange: Exchange): Promise<boolean> {
      if (syncing || !session.active) return false;
      syncing = true;
      failure = undefined;
      review = undefined;
      let request: GroceryRequest | undefined;
      try {
        const start = current();
        const sent = new Map<string, Row>();
        let offset = 0;
        do {
          const { cursor } = current();
          const batch = groceryBatch(session.scope, cursor, start.pending, offset);
          request = Object.freeze({ cursor, ops: batch });
          const reply = await exchange(session.scope, request);
          // Recheck the session and retain edits appended while waiting.
          const before = current();
          const result = changes.parse(reply);
          checkReply(before, batch, result);
          const next = receive(before, batch, result);
          // A later reply may change a field written in an earlier batch.
          // Compare only this sync's last local value for each sent field.
          for (const op of batch) {
            const id = rowKey(op.kind, op.rowId);
            sent.set(id, applyOp(sent.get(id), op));
          }
          const lost = lostEdits(start, sent, next);
          for (const op of next.pending) supersede(lost, op);
          commit(next);
          conflicts = lost;
          offset += batch.length;
        } while (offset < start.pending.length);
        return true;
      } catch (error) {
        // The last committed cursor and original operation IDs remain available for retry.
        failure = error instanceof GrocerySyncError ? error.reason : "unavailable";
        const refused = request && rejectedRename(session.scope, request, error);
        if (refused) offerDiscard(refused);
        return false;
      } finally {
        syncing = false;
      }
    },
  };
}
