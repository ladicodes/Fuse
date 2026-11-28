-- Part 4: observations (chain activity) and retrieved research documents are append-only;
-- updated_at maintenance for mutable Part 4 tables.
CREATE OR REPLACE FUNCTION fuse_reject_observation_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (% rejected)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER chain_activity_append_only BEFORE UPDATE OR DELETE ON "chain_activity"
  FOR EACH ROW EXECUTE FUNCTION fuse_reject_observation_mutation();
--> statement-breakpoint
CREATE TRIGGER research_documents_append_only BEFORE UPDATE OR DELETE ON "research_documents"
  FOR EACH ROW EXECUTE FUNCTION fuse_reject_observation_mutation();
--> statement-breakpoint
CREATE TRIGGER security_settings_set_updated_at BEFORE UPDATE ON "security_settings"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE TRIGGER security_incidents_set_updated_at BEFORE UPDATE ON "security_incidents"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE TRIGGER vault_index_cursors_set_updated_at BEFORE UPDATE ON "vault_index_cursors"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
-- Incidents are never deleted (resolution is a status change).
CREATE OR REPLACE FUNCTION fuse_reject_incident_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'security_incidents rows cannot be deleted' USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER security_incidents_no_delete BEFORE DELETE ON "security_incidents"
  FOR EACH ROW EXECUTE FUNCTION fuse_reject_incident_delete();
