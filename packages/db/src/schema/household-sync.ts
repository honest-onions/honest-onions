// One sequence per namespace orders every kind of mutable state. The app keeps
// a delete marker in place of the row's fields and remembers operation IDs.
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { namespaceId, tenantPolicy } from "../tenancy.ts";
import { namespace } from "./household.ts";

/** Writers lock this row before reading any state they intend to change. */
export const householdSyncClock = pgTable(
  "household_sync_clock",
  {
    namespaceId: namespaceId()
      .primaryKey()
      .references(() => namespace.id),
    seq: integer("seq").notNull().default(0),
  },
  (table) => [check("household_sync_clock_seq", sql`${table.seq} >= 0`), tenantPolicy()],
);

/** The latest state of each row, indexed by the sequence of its last change for incremental pulls. */
export const householdSyncRows = pgTable(
  "household_sync_rows",
  {
    namespaceId: namespaceId().references(() => namespace.id),
    kind: text("kind").notNull(),
    rowId: uuid("row_id").notNull(),
    fields: jsonb("fields").$type<Readonly<Record<string, string | boolean | null>>>().notNull(),
    deleted: boolean("deleted").notNull(),
    seq: integer("seq").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.namespaceId, table.kind, table.rowId] }),
    unique("household_sync_rows_namespace_seq").on(table.namespaceId, table.seq),
    check("household_sync_rows_seq", sql`${table.seq} > 0`),
    check("household_sync_rows_kind", sql`btrim(${table.kind}) <> ''`),
    // The device accepts a flat field map and refuses a key its parser would omit.
    // Strict JSON path keeps arrays intact when checking the type of each value.
    check(
      "household_sync_rows_fields",
      sql`jsonb_typeof(${table.fields}) = 'object'
      and not (${table.fields} ? '__proto__')
      and not (${table.fields} @? 'strict $.* ? (@.type() != "string" && @.type() != "boolean" && @.type() != "null")')`,
    ),
    check("household_sync_rows_deleted", sql`not ${table.deleted} or ${table.fields} = '{}'::jsonb`),
    tenantPolicy(),
  ],
);

/** Retrying an operation ID in the same household cannot overwrite a later edit. */
export const householdSyncOps = pgTable(
  "household_sync_ops",
  {
    namespaceId: namespaceId().references(() => namespace.id),
    opId: uuid("op_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.namespaceId, table.opId] }), tenantPolicy()],
);
