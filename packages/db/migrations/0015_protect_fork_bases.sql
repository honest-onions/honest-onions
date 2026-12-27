ALTER TABLE "fork_bases" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "fork_bases" FROM hon_app;