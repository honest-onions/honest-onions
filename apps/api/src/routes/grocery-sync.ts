// The mobile replica can change manual labels and ticks. Product links and
// pinned recipe sources belong to the server and never cross this boundary.
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { schema } from "@honestonions/db";
import { withHouseholdSync } from "@honestonions/household-sync";
import { groceryExchangeSchemas } from "@honestonions/household-sync/grocery";
import { and, eq, gt } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AppEnv } from "../context.ts";
import { decodeGrocery, editGrocery } from "../groceries.ts";
import { problem, problemResponses } from "../problems.ts";
import { membershipOf } from "./household.ts";

const wire = groceryExchangeSchemas();
const request = wire.request.openapi("GrocerySyncRequest");
const changes = wire.changes.openapi("GroceryChanges");

const syncGrocery = createRoute({
  method: "post",
  path: "/api/v1/grocery/sync",
  operationId: "syncGrocery",
  tags: ["grocery"],
  summary: "Exchange offline grocery edits",
  description:
    "Send the queue's original account and household, the last cursor (initially zero) and ordered edits. " +
    "A new row needs text. Only manual rows can be renamed. Retry with the same operation IDs.",
  request: { body: { required: true, content: { "application/json": { schema: request } } } },
  responses: {
    200: {
      description: "Latest changes in server order, including delete markers, and the next grocery cursor.",
      content: { "application/json": { schema: changes } },
    },
    ...problemResponses,
  },
});

// Throw through the transaction so a refused exchange commits nothing.
class MembershipChanged extends Error {}

class InvalidBatch extends Error {
  readonly pointer: string;
  constructor(field: string) {
    super();
    this.pointer = `/body/${field}`;
  }
}

export function registerGrocerySync(app: OpenAPIHono<AppEnv>, db: NodePgDatabase): void {
  app.openapi(syncGrocery, async (c) => {
    const user = c.var.ctx.user;
    if (!user) return problem(c, "unauthorized");
    const body = c.req.valid("json");
    const membership = await membershipOf(db, user.id);
    if (user.id !== body.account || membership?.householdId !== body.household) return problem(c, "not-found");

    const { householdId } = membership;
    try {
      const result = await withHouseholdSync(db, householdId, async (tx, locked) => {
        // Membership could have changed while the request waited for the clock.
        // Keep this account in the selected household through the entire exchange.
        const { member } = schema;
        const [held] = await tx
          .select({ userId: member.userId })
          .from(member)
          .where(and(eq(member.userId, user.id), eq(member.householdId, householdId)))
          .for("share");
        if (!held) throw new MembershipChanged();

        if (body.cursor > locked.cursor) throw new InvalidBatch("cursor");
        for (const [i, op] of body.ops.entries()) {
          if (op.type === "delete") await locked.apply(op);
          else if (!(await editGrocery(tx, householdId, locked, op, "device"))) {
            throw new InvalidBatch(`ops/${i}/fields`);
          }
        }

        const rows = schema.householdSyncRows;
        const changed = await tx
          .select({ id: rows.rowId, fields: rows.fields, deleted: rows.deleted, seq: rows.seq })
          .from(rows)
          .where(and(eq(rows.namespaceId, householdId), eq(rows.kind, "grocery"), gt(rows.seq, body.cursor)))
          .orderBy(rows.seq);
        // Only a visible change may advance a grocery replica. Other kinds
        // share the household clock and can leave gaps in this sequence.
        return {
          cursor: changed.at(-1)?.seq ?? body.cursor,
          rows: changed.map((entry) => {
            const key = { kind: "grocery" as const, rowId: entry.id };
            if (entry.deleted) return { ...key, deleted: true as const, fields: {} };
            const { text, checked } = decodeGrocery(entry);
            // The mobile client verifies a lone put exactly. Do not invent
            // checked:false for a manual add that only supplied text.
            const fields = entry.fields.checked === undefined ? { text } : { text, checked };
            return { ...key, deleted: false as const, fields };
          }),
        };
      });
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof MembershipChanged) return problem(c, "not-found");
      if (!(error instanceof InvalidBatch)) throw error;
      return problem(c, "validation-failed", { errors: [{ pointer: error.pointer, code: "custom" }] });
    }
  });
}
