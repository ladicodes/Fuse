CREATE TABLE "admin_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"vault_id" uuid NOT NULL,
	"policy_id" uuid,
	"kind" text NOT NULL,
	"signer_wallet" text NOT NULL,
	"message_base64" text NOT NULL,
	"message_hash" text NOT NULL,
	"blockhash" text NOT NULL,
	"last_valid_block_height" bigint NOT NULL,
	"parameters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'prepared' NOT NULL,
	"signature" text,
	"error" jsonb,
	"confirmed_slot" bigint,
	"effects_applied" boolean DEFAULT false NOT NULL,
	"next_check_at" timestamp with time zone,
	"check_count" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "admin_transactions_signature_unique" UNIQUE("signature"),
	CONSTRAINT "admin_transactions_kind_valid" CHECK ("admin_transactions"."kind" IN ('create_vault', 'deposit', 'withdraw', 'pause_vault', 'resume_vault', 'delegate_agent', 'update_policy', 'pause_agent', 'resume_agent', 'revoke_agent')),
	CONSTRAINT "admin_transactions_state_valid" CHECK ("admin_transactions"."state" IN ('prepared', 'submitted', 'confirmed', 'failed', 'expired', 'unknown')),
	CONSTRAINT "admin_transactions_message_hash_format" CHECK ("admin_transactions"."message_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "admin_transactions_signer_format" CHECK ("admin_transactions"."signer_wallet" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "admin_transactions_signature_format" CHECK ("admin_transactions"."signature" IS NULL OR "admin_transactions"."signature" ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
	CONSTRAINT "admin_transactions_signature_required" CHECK ("admin_transactions"."state" = 'prepared' OR "admin_transactions"."state" = 'expired' OR "admin_transactions"."signature" IS NOT NULL),
	CONSTRAINT "admin_transactions_confirmed_slot" CHECK ("admin_transactions"."state" <> 'confirmed' OR "admin_transactions"."confirmed_slot" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "transaction_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"message_base64" text NOT NULL,
	"message_hash" text NOT NULL,
	"blockhash" text NOT NULL,
	"last_valid_block_height" bigint NOT NULL,
	"signature" text,
	"signed_transaction_base64" text,
	"state" text DEFAULT 'prepared' NOT NULL,
	"simulation" jsonb,
	"error" jsonb,
	"broadcast_count" integer DEFAULT 0 NOT NULL,
	"check_count" integer DEFAULT 0 NOT NULL,
	"next_check_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"signed_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "transaction_attempts_request_number_unique" UNIQUE("request_id","attempt_number"),
	CONSTRAINT "transaction_attempts_signature_unique" UNIQUE("signature"),
	CONSTRAINT "transaction_attempts_state_valid" CHECK ("transaction_attempts"."state" IN ('prepared', 'signed', 'submitted', 'confirmed', 'failed', 'expired', 'unknown', 'superseded')),
	CONSTRAINT "transaction_attempts_number_positive" CHECK ("transaction_attempts"."attempt_number" >= 1),
	CONSTRAINT "transaction_attempts_message_hash_format" CHECK ("transaction_attempts"."message_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transaction_attempts_signature_format" CHECK ("transaction_attempts"."signature" IS NULL OR "transaction_attempts"."signature" ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
	CONSTRAINT "transaction_attempts_signed_has_bytes" CHECK ("transaction_attempts"."state" NOT IN ('signed', 'submitted', 'confirmed', 'failed', 'unknown') OR ("transaction_attempts"."signature" IS NOT NULL AND "transaction_attempts"."signed_transaction_base64" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "transaction_confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attempt_id" uuid NOT NULL,
	"signature" text NOT NULL,
	"slot" bigint NOT NULL,
	"commitment" text NOT NULL,
	"succeeded" boolean NOT NULL,
	"error" jsonb,
	"receipt_verified" boolean NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "transaction_confirmations_attempt_unique" UNIQUE("attempt_id"),
	CONSTRAINT "transaction_confirmations_signature_unique" UNIQUE("signature"),
	CONSTRAINT "transaction_confirmations_commitment_valid" CHECK ("transaction_confirmations"."commitment" IN ('confirmed', 'finalized')),
	CONSTRAINT "transaction_confirmations_success_verified" CHECK (NOT "transaction_confirmations"."succeeded" OR "transaction_confirmations"."receipt_verified")
);
--> statement-breakpoint
CREATE TABLE "transaction_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"vault_id" uuid NOT NULL,
	"policy_id" uuid,
	"api_key_id" uuid,
	"idempotency_key" text NOT NULL,
	"payment_id" text NOT NULL,
	"agent_signer" text NOT NULL,
	"policy_address" text NOT NULL,
	"recipient" text NOT NULL,
	"recipient_token_account" text NOT NULL,
	"mint" text NOT NULL,
	"amount" numeric(20, 0) NOT NULL,
	"purpose" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"intent_hash" text NOT NULL,
	"state" text DEFAULT 'REQUESTED' NOT NULL,
	"failure_class" text,
	"reason_code" text,
	"reason_detail" jsonb,
	"security_analysis" jsonb,
	"confirmed_signature" text,
	"confirmed_slot" bigint,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "transaction_requests_agent_idempotency_unique" UNIQUE("agent_id","idempotency_key"),
	CONSTRAINT "transaction_requests_vault_payment_unique" UNIQUE("vault_id","payment_id"),
	CONSTRAINT "transaction_requests_amount_positive_u64" CHECK ("transaction_requests"."amount" > 0 AND "transaction_requests"."amount" <= 18446744073709551615),
	CONSTRAINT "transaction_requests_state_valid" CHECK ("transaction_requests"."state" IN ('REQUESTED', 'VALIDATING', 'BLOCKED', 'AWAITING_SIGNATURE', 'SUBMITTED', 'CONFIRMED', 'FAILED', 'EXPIRED', 'UNKNOWN')),
	CONSTRAINT "transaction_requests_failure_class_valid" CHECK ("transaction_requests"."failure_class" IS NULL OR "transaction_requests"."failure_class" IN ('backend_rejection', 'simulation_rejection', 'onchain_failure', 'rpc_failure', 'blockhash_expired', 'unknown_outcome')),
	CONSTRAINT "transaction_requests_idempotency_format" CHECK ("transaction_requests"."idempotency_key" ~ '^[A-Za-z0-9._:-]{1,128}$'),
	CONSTRAINT "transaction_requests_payment_id_format" CHECK ("transaction_requests"."payment_id" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transaction_requests_signer_format" CHECK ("transaction_requests"."agent_signer" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "transaction_requests_intent_hash_format" CHECK ("transaction_requests"."intent_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transaction_requests_purpose_length" CHECK (char_length("transaction_requests"."purpose") BETWEEN 1 AND 256),
	CONSTRAINT "transaction_requests_metadata_bounded" CHECK (jsonb_typeof("transaction_requests"."metadata") = 'object' AND pg_column_size("transaction_requests"."metadata") <= 4096),
	CONSTRAINT "transaction_requests_confirmed_has_evidence" CHECK ("transaction_requests"."state" <> 'CONFIRMED' OR ("transaction_requests"."confirmed_signature" IS NOT NULL AND "transaction_requests"."confirmed_slot" IS NOT NULL)),
	CONSTRAINT "transaction_requests_blocked_has_reason" CHECK ("transaction_requests"."state" <> 'BLOCKED' OR "transaction_requests"."reason_code" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "admin_transactions" ADD CONSTRAINT "admin_transactions_policy_id_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."policies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_transactions" ADD CONSTRAINT "admin_transactions_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_transactions" ADD CONSTRAINT "admin_transactions_vault_organization_fk" FOREIGN KEY ("vault_id","organization_id") REFERENCES "public"."vaults"("id","organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_attempts" ADD CONSTRAINT "transaction_attempts_request_id_transaction_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."transaction_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_confirmations" ADD CONSTRAINT "transaction_confirmations_attempt_id_transaction_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."transaction_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_requests" ADD CONSTRAINT "transaction_requests_policy_id_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."policies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_requests" ADD CONSTRAINT "transaction_requests_api_key_id_agent_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."agent_api_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_requests" ADD CONSTRAINT "transaction_requests_agent_organization_fk" FOREIGN KEY ("agent_id","organization_id") REFERENCES "public"."agents"("id","organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_requests" ADD CONSTRAINT "transaction_requests_vault_organization_fk" FOREIGN KEY ("vault_id","organization_id") REFERENCES "public"."vaults"("id","organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_transactions_vault_idx" ON "admin_transactions" USING btree ("vault_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "admin_transactions_pending_idx" ON "admin_transactions" USING btree ("next_check_at") WHERE "admin_transactions"."state" IN ('submitted', 'unknown');--> statement-breakpoint
CREATE INDEX "transaction_attempts_pending_idx" ON "transaction_attempts" USING btree ("next_check_at") WHERE "transaction_attempts"."state" IN ('signed', 'submitted', 'unknown');--> statement-breakpoint
CREATE INDEX "transaction_requests_org_created_idx" ON "transaction_requests" USING btree ("organization_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "transaction_requests_agent_created_idx" ON "transaction_requests" USING btree ("agent_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);