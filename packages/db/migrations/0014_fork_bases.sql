CREATE TABLE "fork_bases" (
	"namespace_id" uuid NOT NULL,
	"fork" text NOT NULL,
	"upstream" text NOT NULL,
	"base" text NOT NULL,
	CONSTRAINT "fork_bases_namespace_id_fork_pk" PRIMARY KEY("namespace_id","fork"),
	CONSTRAINT "fork_bases_distinct_refs" CHECK ("fork_bases"."fork" <> "fork_bases"."upstream")
);
--> statement-breakpoint
ALTER TABLE "fork_bases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "fork_bases" ADD CONSTRAINT "fork_bases_namespace_id_fork_refs_namespace_id_name_fk" FOREIGN KEY ("namespace_id","fork") REFERENCES "public"."refs"("namespace_id","name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fork_bases" ADD CONSTRAINT "fork_bases_namespace_id_upstream_refs_namespace_id_name_fk" FOREIGN KEY ("namespace_id","upstream") REFERENCES "public"."refs"("namespace_id","name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fork_bases" ADD CONSTRAINT "fork_bases_namespace_id_base_objects_namespace_id_id_fk" FOREIGN KEY ("namespace_id","base") REFERENCES "public"."objects"("namespace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "fork_bases" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());