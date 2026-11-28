-- Part 2: policy snapshots are observations of on-chain state and are never rewritten.
CREATE OR REPLACE FUNCTION fuse_reject_snapshot_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'policy_snapshots is append-only (% rejected)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER policy_snapshots_append_only BEFORE UPDATE OR DELETE ON "policy_snapshots"
  FOR EACH ROW EXECUTE FUNCTION fuse_reject_snapshot_mutation();
--> statement-breakpoint
CREATE TRIGGER vaults_set_updated_at BEFORE UPDATE ON "vaults"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE TRIGGER policies_set_updated_at BEFORE UPDATE ON "policies"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
