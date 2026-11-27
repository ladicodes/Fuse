-- Part 3: confirmations are observations and never rewritten; updated_at maintenance.
CREATE OR REPLACE FUNCTION fuse_reject_confirmation_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'transaction_confirmations is append-only (% rejected)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER transaction_confirmations_append_only BEFORE UPDATE OR DELETE ON "transaction_confirmations"
  FOR EACH ROW EXECUTE FUNCTION fuse_reject_confirmation_mutation();
--> statement-breakpoint
CREATE TRIGGER admin_transactions_set_updated_at BEFORE UPDATE ON "admin_transactions"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE TRIGGER transaction_requests_set_updated_at BEFORE UPDATE ON "transaction_requests"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
--> statement-breakpoint
CREATE TRIGGER transaction_attempts_set_updated_at BEFORE UPDATE ON "transaction_attempts"
  FOR EACH ROW EXECUTE FUNCTION fuse_set_updated_at();
