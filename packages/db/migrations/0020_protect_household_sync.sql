ALTER TABLE "household_sync_clock" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "household_sync_ops" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "household_sync_rows" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A retry must find its original operation ID and any delete marker.
REVOKE UPDATE, DELETE ON TABLE "household_sync_ops" FROM hon_app;
--> statement-breakpoint
REVOKE DELETE ON TABLE "household_sync_clock", "household_sync_rows" FROM hon_app;
