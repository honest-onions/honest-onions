ALTER TABLE "household_timing" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "member_timing" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "timing_attributions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A change replaces a setting, cascading deletion of the old grant's links.
-- An attribution cannot be reassigned. Withdrawal removes it through its grant.
REVOKE UPDATE ON TABLE "household_timing", "member_timing" FROM hon_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "timing_attributions" FROM hon_app;
--> statement-breakpoint
-- DELETE already cascades. Treat a membership move as departure too, even
-- when issued outside withNamespace(). Restore the caller's tenant before
-- returning. The invoker still needs ordinary DML rights.
CREATE FUNCTION public.forget_member_timing() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog
AS $$
DECLARE
  prior_namespace text := pg_catalog.current_setting('hon.namespace_id', true);
BEGIN
  PERFORM pg_catalog.set_config('hon.namespace_id', OLD.household_id::text, true);
  DELETE FROM public.member_timing
    WHERE namespace_id = OLD.household_id AND user_id = OLD.user_id;
  PERFORM pg_catalog.set_config('hon.namespace_id', coalesce(prior_namespace, ''), true);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.forget_member_timing() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER forget_member_timing
  BEFORE UPDATE OF household_id, user_id ON public.member
  FOR EACH ROW
  WHEN (OLD.household_id IS DISTINCT FROM NEW.household_id OR OLD.user_id IS DISTINCT FROM NEW.user_id)
  EXECUTE FUNCTION public.forget_member_timing();
