CREATE TABLE "kitchen_profiles" (
	"namespace_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"snapshot" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kitchen_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kitchen_profiles" ADD CONSTRAINT "kitchen_profiles_namespace_id_household_namespace_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."household"("namespace_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "kitchen_profiles" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());