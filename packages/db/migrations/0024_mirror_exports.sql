CREATE TABLE "mirror_exports" (
	"namespace_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"refs" jsonb NOT NULL,
	CONSTRAINT "mirror_exports_namespace_id_id_pk" PRIMARY KEY("namespace_id","id"),
	CONSTRAINT "mirror_exports_nonempty" CHECK (jsonb_array_length("mirror_exports"."refs") > 0)
);
--> statement-breakpoint
ALTER TABLE "mirror_exports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mirror_exports" ADD CONSTRAINT "mirror_exports_namespace_id_household_namespace_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."household"("namespace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "mirror_exports" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());