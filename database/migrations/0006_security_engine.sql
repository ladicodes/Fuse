CREATE TABLE "chain_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"vault_id" uuid NOT NULL,
	"signature" text NOT NULL,
	"instruction_index" integer NOT NULL,
	"slot" bigint NOT NULL,
	"block_time" timestamp with time zone,
	"kind" text NOT NULL,
	"succeeded" boolean NOT NULL,
	"origin" text NOT NULL,
	"transaction_request_id" uuid,
	"agent_signer" text,
	"policy_address" text,
	"receipt_address" text,
	"recipient_token_account" text,
	"mint" text,
	"amount" numeric(20, 0),
	"payment_id" text,
	"program_error_code" integer,
	"program_error_name" text,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chain_activity_signature_instruction_unique" UNIQUE("signature","instruction_index"),
	CONSTRAINT "chain_activity_kind_valid" CHECK ("chain_activity"."kind" IN ('payment', 'failed_payment')),
	CONSTRAINT "chain_activity_origin_valid" CHECK ("chain_activity"."origin" IN ('fuse', 'direct')),
	CONSTRAINT "chain_activity_kind_consistent" CHECK (("chain_activity"."kind" = 'payment') = "chain_activity"."succeeded"),
	CONSTRAINT "chain_activity_payment_complete" CHECK (NOT "chain_activity"."succeeded" OR ("chain_activity"."receipt_address" IS NOT NULL AND "chain_activity"."amount" IS NOT NULL)),
	CONSTRAINT "chain_activity_amount_u64" CHECK ("chain_activity"."amount" IS NULL OR ("chain_activity"."amount" > 0 AND "chain_activity"."amount" <= 18446744073709551615)),
	CONSTRAINT "chain_activity_signature_format" CHECK ("chain_activity"."signature" ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
	CONSTRAINT "chain_activity_instruction_index_range" CHECK ("chain_activity"."instruction_index" BETWEEN 0 AND 255)
);
--> statement-breakpoint
CREATE TABLE "research_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"url" text NOT NULL,
	"provenance" text NOT NULL,
	"title" text,
	"content" text NOT NULL,
	"content_sha256" text NOT NULL,
	"truncated" boolean NOT NULL,
	"source_status_code" integer,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "research_documents_provenance_valid" CHECK ("research_documents"."provenance" IN ('firecrawl', 'fixture')),
	CONSTRAINT "research_documents_url_length" CHECK (char_length("research_documents"."url") BETWEEN 1 AND 2048),
	CONSTRAINT "research_documents_title_length" CHECK ("research_documents"."title" IS NULL OR char_length("research_documents"."title") <= 300),
	CONSTRAINT "research_documents_content_bounded" CHECK (char_length("research_documents"."content") <= 50000),
	CONSTRAINT "research_documents_sha_format" CHECK ("research_documents"."content_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "security_incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid,
	"vault_id" uuid,
	"transaction_request_id" uuid,
	"type" text NOT NULL,
	"severity" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"origin" text NOT NULL,
	"detection_source" text NOT NULL,
	"reason_codes" text[] NOT NULL,
	"title" text NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedup_key" text NOT NULL,
	"occurrence_count" integer DEFAULT 1 NOT NULL,
	"observed_signature" text,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by_user_id" uuid,
	"resolved_at" timestamp with time zone,
	"resolved_by_user_id" uuid,
	"resolution_note" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "security_incidents_type_valid" CHECK ("security_incidents"."type" IN ('spending_limit_violation', 'unauthorized_recipient', 'revoked_agent_attempt', 'paused_authority_attempt', 'expired_authorization', 'invalid_mint', 'duplicate_payment_attempt', 'suspicious_payment_pattern', 'potential_prompt_injection', 'ai_flagged_payment', 'security_analysis_unavailable', 'repeated_rejected_attempts', 'simulation_failure', 'onchain_payment_failure')),
	CONSTRAINT "security_incidents_severity_valid" CHECK ("security_incidents"."severity" IN ('info', 'low', 'medium', 'high', 'critical')),
	CONSTRAINT "security_incidents_status_valid" CHECK ("security_incidents"."status" IN ('open', 'acknowledged', 'resolved')),
	CONSTRAINT "security_incidents_origin_valid" CHECK ("security_incidents"."origin" IN ('deterministic_violation', 'backend_blocked', 'ai_flagged', 'onchain_failure', 'simulated_demonstration')),
	CONSTRAINT "security_incidents_source_valid" CHECK ("security_incidents"."detection_source" IN ('deterministic_policy', 'behavioral_heuristic', 'contextual_scanner', 'ai_analysis', 'simulation', 'onchain_observation')),
	CONSTRAINT "security_incidents_reason_codes_bounded" CHECK (cardinality("security_incidents"."reason_codes") BETWEEN 1 AND 16),
	CONSTRAINT "security_incidents_title_length" CHECK (char_length("security_incidents"."title") BETWEEN 1 AND 200),
	CONSTRAINT "security_incidents_evidence_bounded" CHECK (jsonb_typeof("security_incidents"."evidence") = 'object' AND pg_column_size("security_incidents"."evidence") <= 8192),
	CONSTRAINT "security_incidents_dedup_length" CHECK (char_length("security_incidents"."dedup_key") BETWEEN 1 AND 300),
	CONSTRAINT "security_incidents_occurrences_positive" CHECK ("security_incidents"."occurrence_count" >= 1),
	CONSTRAINT "security_incidents_note_length" CHECK ("security_incidents"."resolution_note" IS NULL OR char_length("security_incidents"."resolution_note") <= 1000),
	CONSTRAINT "security_incidents_resolved_consistent" CHECK (("security_incidents"."status" = 'resolved') = ("security_incidents"."resolved_at" IS NOT NULL)),
	CONSTRAINT "security_incidents_ack_consistent" CHECK ("security_incidents"."status" = 'open' OR "security_incidents"."acknowledged_at" IS NOT NULL OR "security_incidents"."resolved_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "security_settings" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"heuristic_block_severity" text DEFAULT 'high' NOT NULL,
	"ai_block_score" integer DEFAULT 70 NOT NULL,
	"thresholds" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "security_settings_mode_valid" CHECK ("security_settings"."mode" IN ('deterministic_only', 'advisory', 'required')),
	CONSTRAINT "security_settings_heuristic_valid" CHECK ("security_settings"."heuristic_block_severity" IN ('medium', 'high', 'critical', 'off')),
	CONSTRAINT "security_settings_ai_score_range" CHECK ("security_settings"."ai_block_score" BETWEEN 1 AND 100),
	CONSTRAINT "security_settings_thresholds_bounded" CHECK (jsonb_typeof("security_settings"."thresholds") = 'object' AND pg_column_size("security_settings"."thresholds") <= 2048)
);
--> statement-breakpoint
CREATE TABLE "vault_index_cursors" (
	"vault_id" uuid PRIMARY KEY NOT NULL,
	"head_signature" text,
	"pending_head_signature" text,
	"backfill_before_signature" text,
	"processed_count" integer DEFAULT 0 NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vault_index_cursors_error_length" CHECK ("vault_index_cursors"."last_error" IS NULL OR char_length("vault_index_cursors"."last_error") <= 500)
);
--> statement-breakpoint
ALTER TABLE "chain_activity" ADD CONSTRAINT "chain_activity_transaction_request_id_transaction_requests_id_fk" FOREIGN KEY ("transaction_request_id") REFERENCES "public"."transaction_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chain_activity" ADD CONSTRAINT "chain_activity_vault_organization_fk" FOREIGN KEY ("vault_id","organization_id") REFERENCES "public"."vaults"("id","organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "research_documents" ADD CONSTRAINT "research_documents_agent_organization_fk" FOREIGN KEY ("agent_id","organization_id") REFERENCES "public"."agents"("id","organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_incidents" ADD CONSTRAINT "security_incidents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_incidents" ADD CONSTRAINT "security_incidents_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_incidents" ADD CONSTRAINT "security_incidents_vault_id_vaults_id_fk" FOREIGN KEY ("vault_id") REFERENCES "public"."vaults"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_incidents" ADD CONSTRAINT "security_incidents_transaction_request_id_transaction_requests_id_fk" FOREIGN KEY ("transaction_request_id") REFERENCES "public"."transaction_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_incidents" ADD CONSTRAINT "security_incidents_acknowledged_by_user_id_users_id_fk" FOREIGN KEY ("acknowledged_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_incidents" ADD CONSTRAINT "security_incidents_resolved_by_user_id_users_id_fk" FOREIGN KEY ("resolved_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_settings" ADD CONSTRAINT "security_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_settings" ADD CONSTRAINT "security_settings_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vault_index_cursors" ADD CONSTRAINT "vault_index_cursors_vault_id_vaults_id_fk" FOREIGN KEY ("vault_id") REFERENCES "public"."vaults"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chain_activity_receipt_unique" ON "chain_activity" USING btree ("receipt_address") WHERE "chain_activity"."succeeded";--> statement-breakpoint
CREATE INDEX "chain_activity_org_time_idx" ON "chain_activity" USING btree ("organization_id","observed_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "chain_activity_vault_slot_idx" ON "chain_activity" USING btree ("vault_id","slot" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "research_documents_agent_fetched_idx" ON "research_documents" USING btree ("agent_id","fetched_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "security_incidents_open_dedup_unique" ON "security_incidents" USING btree ("organization_id","dedup_key") WHERE "security_incidents"."status" <> 'resolved';--> statement-breakpoint
CREATE INDEX "security_incidents_org_last_seen_idx" ON "security_incidents" USING btree ("organization_id","last_seen_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "security_incidents_org_status_idx" ON "security_incidents" USING btree ("organization_id","status","severity");--> statement-breakpoint
CREATE INDEX "security_incidents_request_idx" ON "security_incidents" USING btree ("transaction_request_id");--> statement-breakpoint
CREATE INDEX "transaction_requests_org_state_idx" ON "transaction_requests" USING btree ("organization_id","state");--> statement-breakpoint
ALTER TABLE "transaction_requests" ADD CONSTRAINT "transaction_requests_security_analysis_bounded" CHECK ("transaction_requests"."security_analysis" IS NULL OR pg_column_size("transaction_requests"."security_analysis") <= 32768);