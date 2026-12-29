CREATE TABLE "household_skus" (
	"namespace_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"snapshot" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "household_skus" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "household_skus" ADD CONSTRAINT "household_skus_namespace_id_household_namespace_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."household"("namespace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "household_skus" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());