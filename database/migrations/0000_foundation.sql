CREATE TABLE "agent_api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_digest" text NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" uuid,
	"revocation_reason" text,
	"last_used_at" timestamp with time zone,
	"rotated_from_key_id" uuid,
	CONSTRAINT "agent_api_keys_prefix_unique" UNIQUE("key_prefix"),
	CONSTRAINT "agent_api_keys_digest_unique" UNIQUE("key_digest"),
	CONSTRAINT "agent_api_keys_rotated_from_unique" UNIQUE("rotated_from_key_id"),
	CONSTRAINT "agent_api_keys_name_length" CHECK (char_length("agent_api_keys"."name") BETWEEN 1 AND 100),
	CONSTRAINT "agent_api_keys_prefix_format" CHECK ("agent_api_keys"."key_prefix" ~ '^[a-z0-9]{12}$'),
	CONSTRAINT "agent_api_keys_digest_format" CHECK ("agent_api_keys"."key_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "agent_api_keys_expiry_after_creation" CHECK ("agent_api_keys"."expires_at" IS NULL OR "agent_api_keys"."expires_at" > "agent_api_keys"."created_at"),
	CONSTRAINT "agent_api_keys_revoked_after_creation" CHECK ("agent_api_keys"."revoked_at" IS NULL OR "agent_api_keys"."revoked_at" >= "agent_api_keys"."created_at"),
	CONSTRAINT "agent_api_keys_revocation_consistent" CHECK (("agent_api_keys"."revoked_at" IS NULL) = ("agent_api_keys"."revocation_reason" IS NULL)),
	CONSTRAINT "agent_api_keys_revocation_reason_valid" CHECK ("agent_api_keys"."revocation_reason" IS NULL OR "agent_api_keys"."revocation_reason" IN ('manual', 'rotated')),
	CONSTRAINT "agent_api_keys_not_self_rotated" CHECK ("agent_api_keys"."rotated_from_key_id" IS NULL OR "agent_api_keys"."rotated_from_key_id" <> "agent_api_keys"."id")
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"public_key" text,
	"public_key_verified_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_observed_at" timestamp with time zone,
	CONSTRAINT "agents_public_key_unique" UNIQUE("public_key"),
	CONSTRAINT "agents_id_organization_unique" UNIQUE("id","organization_id"),
	CONSTRAINT "agents_name_length" CHECK (char_length("agents"."name") BETWEEN 1 AND 100),
	CONSTRAINT "agents_description_length" CHECK ("agents"."description" IS NULL OR char_length("agents"."description") <= 1000),
	CONSTRAINT "agents_public_key_format" CHECK ("agents"."public_key" IS NULL OR "agents"."public_key" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "agents_public_key_verified_consistent" CHECK (("agents"."public_key" IS NULL) = ("agents"."public_key_verified_at" IS NULL)),
	CONSTRAINT "agents_status_valid" CHECK ("agents"."status" IN ('active', 'disabled')),
	CONSTRAINT "agents_metadata_bounded" CHECK (jsonb_typeof("agents"."metadata") = 'object' AND pg_column_size("agents"."metadata") <= 8192)
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"organization_id" uuid,
	"actor_type" text NOT NULL,
	"actor_id" uuid,
	"action" text NOT NULL,
	"resource_type" text,
	"resource_id" text,
	"outcome" text NOT NULL,
	"request_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "audit_events_actor_type_valid" CHECK ("audit_events"."actor_type" IN ('user', 'agent', 'system', 'anonymous')),
	CONSTRAINT "audit_events_outcome_valid" CHECK ("audit_events"."outcome" IN ('success', 'failure')),
	CONSTRAINT "audit_events_action_format" CHECK ("audit_events"."action" ~ '^[a-z_]+(\.[a-z_]+)+$'),
	CONSTRAINT "audit_events_metadata_bounded" CHECK (jsonb_typeof("audit_events"."metadata") = 'object' AND pg_column_size("audit_events"."metadata") <= 16384)
);
--> statement-breakpoint
CREATE TABLE "organization_memberships" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"added_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_memberships_pk" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "organization_memberships_role_valid" CHECK ("organization_memberships"."role" IN ('owner', 'operator'))
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_name_length" CHECK (char_length("organizations"."name") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "user_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_digest" text NOT NULL,
	"wallet_address" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "user_sessions_token_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "user_sessions_digest_format" CHECK ("user_sessions"."token_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "user_sessions_expiry_after_creation" CHECK ("user_sessions"."expires_at" > "user_sessions"."created_at"),
	CONSTRAINT "user_sessions_revoked_after_creation" CHECK ("user_sessions"."revoked_at" IS NULL OR "user_sessions"."revoked_at" >= "user_sessions"."created_at")
);
--> statement-breakpoint
CREATE TABLE "user_wallets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"address" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"verification_challenge_id" uuid NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_wallets_address_unique" UNIQUE("address"),
	CONSTRAINT "user_wallets_challenge_unique" UNIQUE("verification_challenge_id"),
	CONSTRAINT "user_wallets_address_format" CHECK ("user_wallets"."address" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_display_name_length" CHECK ("users"."display_name" IS NULL OR char_length("users"."display_name") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "wallet_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action" text NOT NULL,
	"address" text NOT NULL,
	"nonce" text NOT NULL,
	"domain" text NOT NULL,
	"uri" text NOT NULL,
	"chain_id" text NOT NULL,
	"message" text NOT NULL,
	"user_id" uuid,
	"agent_id" uuid,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "wallet_challenges_nonce_unique" UNIQUE("nonce"),
	CONSTRAINT "wallet_challenges_action_valid" CHECK ("wallet_challenges"."action" IN ('sign_in', 'link_wallet', 'associate_agent_key')),
	CONSTRAINT "wallet_challenges_address_format" CHECK ("wallet_challenges"."address" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
	CONSTRAINT "wallet_challenges_nonce_format" CHECK ("wallet_challenges"."nonce" ~ '^[A-Za-z0-9]{16,64}$'),
	CONSTRAINT "wallet_challenges_message_length" CHECK (char_length("wallet_challenges"."message") <= 2048),
	CONSTRAINT "wallet_challenges_expiry_window" CHECK ("wallet_challenges"."expires_at" > "wallet_challenges"."issued_at" AND "wallet_challenges"."expires_at" <= "wallet_challenges"."issued_at" + interval '15 minutes'),
	CONSTRAINT "wallet_challenges_consumed_after_issue" CHECK ("wallet_challenges"."consumed_at" IS NULL OR "wallet_challenges"."consumed_at" >= "wallet_challenges"."issued_at"),
	CONSTRAINT "wallet_challenges_action_binding" CHECK (("wallet_challenges"."action" = 'sign_in' AND "wallet_challenges"."user_id" IS NULL AND "wallet_challenges"."agent_id" IS NULL)
        OR ("wallet_challenges"."action" = 'link_wallet' AND "wallet_challenges"."user_id" IS NOT NULL AND "wallet_challenges"."agent_id" IS NULL)
        OR ("wallet_challenges"."action" = 'associate_agent_key' AND "wallet_challenges"."user_id" IS NOT NULL AND "wallet_challenges"."agent_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD CONSTRAINT "agent_api_keys_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD CONSTRAINT "agent_api_keys_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD CONSTRAINT "agent_api_keys_rotated_from_key_id_agent_api_keys_id_fk" FOREIGN KEY ("rotated_from_key_id") REFERENCES "public"."agent_api_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD CONSTRAINT "agent_api_keys_agent_organization_fk" FOREIGN KEY ("agent_id","organization_id") REFERENCES "public"."agents"("id","organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_added_by_user_id_users_id_fk" FOREIGN KEY ("added_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_wallets" ADD CONSTRAINT "user_wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_wallets" ADD CONSTRAINT "user_wallets_verification_challenge_id_wallet_challenges_id_fk" FOREIGN KEY ("verification_challenge_id") REFERENCES "public"."wallet_challenges"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_challenges" ADD CONSTRAINT "wallet_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_challenges" ADD CONSTRAINT "wallet_challenges_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_api_keys_agent_idx" ON "agent_api_keys" USING btree ("agent_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "agents_organization_name_unique" ON "agents" USING btree ("organization_id",lower("name"));--> statement-breakpoint
CREATE INDEX "agents_organization_created_idx" ON "agents" USING btree ("organization_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_events_organization_time_idx" ON "audit_events" USING btree ("organization_id","occurred_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_events_actor_idx" ON "audit_events" USING btree ("actor_type","actor_id");--> statement-breakpoint
CREATE INDEX "organization_memberships_user_idx" ON "organization_memberships" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_sessions_user_idx" ON "user_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_wallets_one_primary_per_user" ON "user_wallets" USING btree ("user_id") WHERE "user_wallets"."is_primary";--> statement-breakpoint
CREATE INDEX "user_wallets_user_idx" ON "user_wallets" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "wallet_challenges_expires_idx" ON "wallet_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "wallet_challenges_address_idx" ON "wallet_challenges" USING btree ("address","issued_at");