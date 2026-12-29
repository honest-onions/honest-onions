ALTER TABLE "household_skus" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Clearing all corrections must still consume a revision. Never reopen the first save.
REVOKE DELETE ON TABLE "household_skus" FROM hon_app;
