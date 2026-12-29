ALTER TABLE "mirror_exports" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The app can remove a selection, but cannot change it or reissue its id.
REVOKE UPDATE, INSERT ON TABLE "mirror_exports" FROM hon_app;
--> statement-breakpoint
GRANT INSERT ("namespace_id", "refs") ON TABLE "mirror_exports" TO hon_app;
