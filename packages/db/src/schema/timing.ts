import { sql } from "drizzle-orm";
import { foreignKey, index, pgPolicy, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { namespaceId, tenantPolicy } from "../tenancy.ts";
import { cookEvents } from "./cooks.ts";
import { household, member } from "./household.ts";

// An off setting still has a revision for compare-and-swap. Only a current
// grant can be referenced by a member's opt-in or an attribution.
const permission = () => ({
  revision: uuid("revision").notNull().defaultRandom(),
  since: timestamp("since", { withTimezone: true }),
  grantId: uuid("grant_id").generatedAlwaysAs(sql`case when "since" is not null then "revision" end`),
});

export const householdTiming = pgTable(
  "household_timing",
  {
    namespaceId: namespaceId()
      .primaryKey()
      .references(() => household.namespaceId, { onDelete: "cascade" }),
    ...permission(),
  },
  (table) => [unique("household_timing_grant").on(table.namespaceId, table.grantId), tenantPolicy()],
);

/** Removing a household grant or membership removes the member's setting and all its attributions. */
export const memberTiming = pgTable(
  "member_timing",
  {
    namespaceId: namespaceId(),
    userId: text("user_id").notNull(),
    householdGrant: uuid("household_grant").notNull(),
    ...permission(),
  },
  (table) => [
    primaryKey({ columns: [table.namespaceId, table.userId] }),
    unique("member_timing_grant").on(table.namespaceId, table.grantId),
    foreignKey({
      name: "member_timing_household_fk",
      columns: [table.namespaceId, table.householdGrant],
      foreignColumns: [householdTiming.namespaceId, householdTiming.grantId],
    }).onDelete("cascade"),
    foreignKey({
      name: "member_timing_member_fk",
      columns: [table.namespaceId, table.userId],
      foreignColumns: [member.householdId, member.userId],
    }).onDelete("cascade"),
    tenantPolicy(),
  ],
);

/** The only link from a CookEvent to its recorder. No identity is copied onto the Cook or event. */
export const timingAttributions = pgTable(
  "timing_attributions",
  {
    namespaceId: namespaceId(),
    eventId: uuid("event_id").notNull(),
    memberGrant: uuid("member_grant").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.namespaceId, table.eventId] }),
    index("timing_attributions_member").on(table.namespaceId, table.memberGrant),
    foreignKey({
      name: "timing_attributions_event_fk",
      columns: [table.namespaceId, table.eventId],
      foreignColumns: [cookEvents.namespaceId, cookEvents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "timing_attributions_member_fk",
      columns: [table.namespaceId, table.memberGrant],
      foreignColumns: [memberTiming.namespaceId, memberTiming.grantId],
    }).onDelete("cascade"),
    // Current grants must cover both timestamps, even when permission
    // changes within the same transaction. Check at database precision.
    pgPolicy("new_timing_event", {
      as: "restrictive",
      for: "insert",
      withCheck: sql`exists (
        select from public.cook_events e
        join public.member_timing m on m.namespace_id = e.namespace_id
        join public.household_timing h on h.namespace_id = m.namespace_id and h.grant_id = m.household_grant
        where e.namespace_id = timing_attributions.namespace_id
          and e.id = timing_attributions.event_id
          and m.grant_id = timing_attributions.member_grant
          and e.created_at = transaction_timestamp()
          and e.created_at >= h.since and e.created_at >= m.since
          and e.at >= h.since and e.at >= m.since
          and e.at <= clock_timestamp()
      )`,
    }),
    tenantPolicy(),
  ],
);
