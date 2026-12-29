// Recipe Versions as immutable content-addressed objects, and refs (a recipe's head) that move only by
// compare-and-swap (ADR-003). `objects` is append-only: the migration revokes UPDATE and DELETE from the app
// role, so an object's body and id can never disagree.
import { sql } from "drizzle-orm";
import { check, foreignKey, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { namespaceId, tenantPolicy } from "../tenancy.ts";
import { household, namespace } from "./household.ts";

const at = (name: string) => timestamp(name, { withTimezone: true });

/** What an object may hold: a recipe Version, for now. The database allows no other kind. */
export const OBJECT_KINDS = ["version"] as const;

/** One stored recipe Version, keyed by its content id; the body is its canonical form. Never updated or deleted. */
export const objects = pgTable(
  "objects",
  {
    namespaceId: namespaceId().references(() => namespace.id),
    id: text("id").notNull(),
    kind: text("kind", { enum: OBJECT_KINDS }).notNull(),
    body: jsonb("body").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.namespaceId, table.id] }),
    check("objects_kind", sql`${table.kind} in ('version')`),
    tenantPolicy(),
  ],
);

/** A named branch: a recipe's head, moving from one Version to the next; `seq` counts the moves from 1. */
export const refs = pgTable(
  "refs",
  {
    namespaceId: namespaceId(),
    name: text("name").notNull(),
    target: text("target").notNull(),
    seq: integer("seq").notNull(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.namespaceId, table.name] }),
    foreignKey({ columns: [table.namespaceId, table.target], foreignColumns: [objects.namespaceId, objects.id] }),
    tenantPolicy(),
  ],
);

/** A fork's original upstream ref and immutable common base, independent of subsequent ref moves. */
export const forkBases = pgTable(
  "fork_bases",
  {
    namespaceId: namespaceId(),
    fork: text("fork").notNull(),
    upstream: text("upstream").notNull(),
    base: text("base").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.namespaceId, table.fork] }),
    foreignKey({
      columns: [table.namespaceId, table.fork],
      foreignColumns: [refs.namespaceId, refs.name],
    }),
    foreignKey({
      columns: [table.namespaceId, table.upstream],
      foreignColumns: [refs.namespaceId, refs.name],
    }),
    foreignKey({
      columns: [table.namespaceId, table.base],
      foreignColumns: [objects.namespaceId, objects.id],
    }),
    check("fork_bases_distinct_refs", sql`${table.fork} <> ${table.upstream}`),
    tenantPolicy(),
  ],
);

/** One immutable set of exported ref names, targets and counters. Recipe bodies stay in objects. */
export const mirrorExports = pgTable(
  "mirror_exports",
  {
    namespaceId: namespaceId().references(() => household.namespaceId, { onDelete: "cascade" }),
    id: uuid("id").notNull().defaultRandom(),
    refs: jsonb("refs").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.namespaceId, table.id] }),
    check("mirror_exports_nonempty", sql`jsonb_array_length(${table.refs}) > 0`),
    tenantPolicy(),
  ],
);
