CREATE TABLE "policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"vault_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"address" text NOT NULL,
	"agent_signer" text NOT NULL,
	"onchain_state" text DEFAULT 'pending' NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policies_address_unique" UNIQUE("address"),
	CONSTRAINT "policies_vault_signer_unique" UNIQUE("vault_id","agent_signer"),
	CONSTRAINT "policies_address_format" CHECK ("policies"."address" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "policies_signer_format" CHECK ("policies"."agent_signer" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "policies_onchain_state_valid" CHECK ("policies"."onchain_state" IN ('pending', 'active', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "policy_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"policy_id" uuid NOT NULL,
	"observed_slot" bigint NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"policy_version" integer NOT NULL,
	"max_per_payment" numeric(20, 0) NOT NULL,
	"daily_limit" numeric(20, 0) NOT NULL,
	"lifetime_limit" numeric(20, 0) NOT NULL,
	"valid_from" bigint NOT NULL,
	"valid_until" bigint NOT NULL,
	"recipient_mode" text NOT NULL,
	"allowlist" text[] NOT NULL,
	"day_index" bigint NOT NULL,
	"spent_in_day" numeric(20, 0) NOT NULL,
	"lifetime_spent" numeric(20, 0) NOT NULL,
	"payment_count" numeric(20, 0) NOT NULL,
	CONSTRAINT "policy_snapshots_status_valid" CHECK ("policy_snapshots"."status" IN ('active', 'paused', 'revoked')),
	CONSTRAINT "policy_snapshots_mode_valid" CHECK ("policy_snapshots"."recipient_mode" IN ('allowlist', 'unrestricted')),
	CONSTRAINT "policy_snapshots_version_positive" CHECK ("policy_snapshots"."policy_version" >= 1),
	CONSTRAINT "policy_snapshots_allowlist_bounded" CHECK (cardinality("policy_snapshots"."allowlist") <= 10),
	CONSTRAINT "policy_snapshots_max_u64" CHECK ("policy_snapshots"."max_per_payment" >= 0 AND "policy_snapshots"."max_per_payment" <= 18446744073709551615),
	CONSTRAINT "policy_snapshots_daily_u64" CHECK ("policy_snapshots"."daily_limit" >= 0 AND "policy_snapshots"."daily_limit" <= 18446744073709551615),
	CONSTRAINT "policy_snapshots_lifetime_u64" CHECK ("policy_snapshots"."lifetime_limit" >= 0 AND "policy_snapshots"."lifetime_limit" <= 18446744073709551615),
	CONSTRAINT "policy_snapshots_spent_u64" CHECK ("policy_snapshots"."spent_in_day" >= 0 AND "policy_snapshots"."spent_in_day" <= 18446744073709551615),
	CONSTRAINT "policy_snapshots_lifetime_spent_u64" CHECK ("policy_snapshots"."lifetime_spent" >= 0 AND "policy_snapshots"."lifetime_spent" <= 18446744073709551615),
	CONSTRAINT "policy_snapshots_count_u64" CHECK ("policy_snapshots"."payment_count" >= 0 AND "policy_snapshots"."payment_count" <= 18446744073709551615)
);
--> statement-breakpoint
CREATE TABLE "vaults" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"cluster" text NOT NULL,
	"program_id" text NOT NULL,
	"address" text NOT NULL,
	"owner_wallet" text NOT NULL,
	"vault_index" numeric(20, 0) NOT NULL,
	"mint" text NOT NULL,
	"token_account" text NOT NULL,
	"label" text NOT NULL,
	"onchain_state" text DEFAULT 'pending' NOT NULL,
	"status_cache" text,
	"last_synced_slot" bigint,
	"last_synced_at" timestamp with time zone,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vaults_chain_address_unique" UNIQUE("cluster","program_id","address"),
	CONSTRAINT "vaults_owner_index_unique" UNIQUE("cluster","program_id","owner_wallet","vault_index"),
	CONSTRAINT "vaults_id_organization_unique" UNIQUE("id","organization_id"),
	CONSTRAINT "vaults_address_format" CHECK ("vaults"."address" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "vaults_owner_format" CHECK ("vaults"."owner_wallet" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "vaults_mint_format" CHECK ("vaults"."mint" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "vaults_program_format" CHECK ("vaults"."program_id" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "vaults_vault_index_u64" CHECK ("vaults"."vault_index" >= 0 AND "vaults"."vault_index" <= 18446744073709551615),
	CONSTRAINT "vaults_label_length" CHECK (char_length("vaults"."label") BETWEEN 1 AND 100),
	CONSTRAINT "vaults_cluster_valid" CHECK ("vaults"."cluster" IN ('devnet', 'testnet', 'localnet', 'mainnet')),
	CONSTRAINT "vaults_onchain_state_valid" CHECK ("vaults"."onchain_state" IN ('pending', 'active', 'failed')),
	CONSTRAINT "vaults_status_cache_valid" CHECK ("vaults"."status_cache" IS NULL OR "vaults"."status_cache" IN ('active', 'paused'))
);
--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_vault_organization_fk" FOREIGN KEY ("vault_id","organization_id") REFERENCES "public"."vaults"("id","organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_agent_organization_fk" FOREIGN KEY ("agent_id","organization_id") REFERENCES "public"."agents"("id","organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_snapshots" ADD CONSTRAINT "policy_snapshots_policy_id_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."policies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vaults" ADD CONSTRAINT "vaults_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vaults" ADD CONSTRAINT "vaults_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "policies_agent_idx" ON "policies" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "policy_snapshots_policy_slot_idx" ON "policy_snapshots" USING btree ("policy_id","observed_slot" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "vaults_organization_created_idx" ON "vaults" USING btree ("organization_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);