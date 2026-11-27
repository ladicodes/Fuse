-- Part 1 triggers (hand-written custom migration).
--
-- 1. updated_at maintenance: application code never has to remember to bump updated_at.
-- 2. audit_events is append-only: UPDATE and DELETE are rejected for every role, including the
--    application role. TRUNCATE is intentionally not blocked so isolated test databases can be
--    reset; production deployments must not grant TRUNCATE on audit_events to the app role
--    (see docs/ARCHITECTURE.md §5.4).

CREATE OR REPLACE FUNCTION fuse_set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Activity heartbeats (last_observed_at / last_used_at) are not modifications of the record.
  IF (to_jsonb(NEW) - 'updated_at' - 'last_observed_at' - 'last_used_at')
       IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'last_observed_at' - 'last_used_at') THEN
    NEW.updated_at := now();
  ELSE
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON "users"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE TRIGGER organizations_set_updated_at BEFORE UPDATE ON "organizations"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE TRIGGER organization_memberships_set_updated_at BEFORE UPDATE ON "organization_memberships"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE TRIGGER agents_set_updated_at BEFORE UPDATE ON "agents"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION fuse_reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only (% rejected)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION fuse_reject_audit_mutation();
