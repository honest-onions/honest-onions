-- Drizzle emitted the member key after the foreign key that needs it.
ALTER TABLE "member" ADD CONSTRAINT "member_household_user" UNIQUE("household_id","user_id");--> statement-breakpoint
CREATE TABLE "household_timing" (
	"namespace_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"since" timestamp with time zone,
	"grant_id" uuid GENERATED ALWAYS AS (case when "since" is not null then "revision" end) STORED,
	CONSTRAINT "household_timing_grant" UNIQUE("namespace_id","grant_id")
);
--> statement-breakpoint
ALTER TABLE "household_timing" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "member_timing" (
	"namespace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"household_grant" uuid NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"since" timestamp with time zone,
	"grant_id" uuid GENERATED ALWAYS AS (case when "since" is not null then "revision" end) STORED,
	CONSTRAINT "member_timing_namespace_id_user_id_pk" PRIMARY KEY("namespace_id","user_id"),
	CONSTRAINT "member_timing_grant" UNIQUE("namespace_id","grant_id")
);
--> statement-breakpoint
ALTER TABLE "member_timing" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "timing_attributions" (
	"namespace_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"member_grant" uuid NOT NULL,
	CONSTRAINT "timing_attributions_namespace_id_event_id_pk" PRIMARY KEY("namespace_id","event_id")
);
--> statement-breakpoint
ALTER TABLE "timing_attributions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "household_timing" ADD CONSTRAINT "household_timing_namespace_id_household_namespace_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."household"("namespace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_timing" ADD CONSTRAINT "member_timing_household_fk" FOREIGN KEY ("namespace_id","household_grant") REFERENCES "public"."household_timing"("namespace_id","grant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_timing" ADD CONSTRAINT "member_timing_member_fk" FOREIGN KEY ("namespace_id","user_id") REFERENCES "public"."member"("household_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timing_attributions" ADD CONSTRAINT "timing_attributions_event_fk" FOREIGN KEY ("namespace_id","event_id") REFERENCES "public"."cook_events"("namespace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timing_attributions" ADD CONSTRAINT "timing_attributions_member_fk" FOREIGN KEY ("namespace_id","member_grant") REFERENCES "public"."member_timing"("namespace_id","grant_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "timing_attributions_member" ON "timing_attributions" USING btree ("namespace_id","member_grant");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "household_timing" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "member_timing" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());--> statement-breakpoint
CREATE POLICY "new_timing_event" ON "timing_attributions" AS RESTRICTIVE FOR INSERT TO public WITH CHECK (exists (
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
      ));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "timing_attributions" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());