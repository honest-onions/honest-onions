CREATE TABLE "household_sync_clock" (
	"namespace_id" uuid PRIMARY KEY NOT NULL,
	"seq" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "household_sync_clock_seq" CHECK ("household_sync_clock"."seq" >= 0)
);
--> statement-breakpoint
ALTER TABLE "household_sync_clock" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "household_sync_ops" (
	"namespace_id" uuid NOT NULL,
	"op_id" uuid NOT NULL,
	CONSTRAINT "household_sync_ops_namespace_id_op_id_pk" PRIMARY KEY("namespace_id","op_id")
);
--> statement-breakpoint
ALTER TABLE "household_sync_ops" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "household_sync_rows" (
	"namespace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"row_id" uuid NOT NULL,
	"fields" jsonb NOT NULL,
	"deleted" boolean NOT NULL,
	"seq" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "household_sync_rows_namespace_id_kind_row_id_pk" PRIMARY KEY("namespace_id","kind","row_id"),
	CONSTRAINT "household_sync_rows_namespace_seq" UNIQUE("namespace_id","seq"),
	CONSTRAINT "household_sync_rows_seq" CHECK ("household_sync_rows"."seq" > 0),
	CONSTRAINT "household_sync_rows_kind" CHECK (btrim("household_sync_rows"."kind") <> ''),
	CONSTRAINT "household_sync_rows_fields" CHECK (jsonb_typeof("household_sync_rows"."fields") = 'object'
      and not ("household_sync_rows"."fields" ? '__proto__')
      and not ("household_sync_rows"."fields" @? 'strict $.* ? (@.type() != "string" && @.type() != "boolean" && @.type() != "null")')),
	CONSTRAINT "household_sync_rows_deleted" CHECK (not "household_sync_rows"."deleted" or "household_sync_rows"."fields" = '{}'::jsonb)
);
--> statement-breakpoint
ALTER TABLE "household_sync_rows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "household_sync_clock" ADD CONSTRAINT "household_sync_clock_namespace_id_namespace_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."namespace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "household_sync_ops" ADD CONSTRAINT "household_sync_ops_namespace_id_namespace_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."namespace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "household_sync_rows" ADD CONSTRAINT "household_sync_rows_namespace_id_namespace_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."namespace"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "household_sync_clock" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "household_sync_ops" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "household_sync_rows" AS PERMISSIVE FOR ALL TO public USING (namespace_id = hon_namespace_id()) WITH CHECK (namespace_id = hon_namespace_id());