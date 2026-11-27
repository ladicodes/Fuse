import { randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../helpers/test-db.js";

/**
 * Database-level integrity: these constraints hold even if application code is wrong.
 * Tests write raw SQL directly against a real PostgreSQL database.
 */
const ADDRESS_A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const ADDRESS_B = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const DIGEST = "a".repeat(64);

describe("database constraints (real PostgreSQL)", () => {
  let db: TestDatabase;
  let sql: Sql;
  let userId: string;
  let orgId: string;
  let otherOrgId: string;
  let agentId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    // A plain client: drizzle replaces date parsers on the client it wraps.
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql.end();
    await db.drop();
  });

  beforeEach(async () => {
    await sql`TRUNCATE users, organizations, organization_memberships, agents, agent_api_keys, wallet_challenges, user_wallets, user_sessions, audit_events, vaults, policies, policy_snapshots, admin_transactions, transaction_requests, transaction_attempts, transaction_confirmations CASCADE`;
    [{ id: userId }] = (await sql`INSERT INTO users DEFAULT VALUES RETURNING id`) as unknown as [{ id: string }];
    [{ id: orgId }] = (await sql`INSERT INTO organizations (name, created_by_user_id) VALUES ('A', ${userId}) RETURNING id`) as unknown as [{ id: string }];
    [{ id: otherOrgId }] = (await sql`INSERT INTO organizations (name, created_by_user_id) VALUES ('B', ${userId}) RETURNING id`) as unknown as [{ id: string }];
    [{ id: agentId }] = (await sql`
      INSERT INTO agents (organization_id, name, created_by_user_id) VALUES (${orgId}, 'agent', ${userId}) RETURNING id
    `) as unknown as [{ id: string }];
  });

  const rejects = async (query: Promise<unknown>, constraint: string) => {
    await expect(query).rejects.toMatchObject({ constraint_name: constraint });
  };

  const insertKey = (overrides: Record<string, unknown> = {}) => {
    const row = {
      agent_id: agentId,
      organization_id: orgId,
      name: "k",
      key_prefix: "abcdefghijkl",
      key_digest: DIGEST,
      created_by_user_id: userId,
      created_at: new Date(),
      ...overrides,
    };
    return sql`INSERT INTO agent_api_keys ${sql(row)}`;
  };

  it("enforces membership role values and the composite primary key", async () => {
    await rejects(
      sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'admin')`,
      "organization_memberships_role_valid",
    );
    await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'owner')`;
    await rejects(
      sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'operator')`,
      "organization_memberships_pk",
    );
  });

  it("makes agent names unique per organization, case-insensitively", async () => {
    await rejects(
      sql`INSERT INTO agents (organization_id, name, created_by_user_id) VALUES (${orgId}, 'AGENT', ${userId})`,
      "agents_organization_name_unique",
    );
    // Same name in another organization is fine.
    await sql`INSERT INTO agents (organization_id, name, created_by_user_id) VALUES (${otherOrgId}, 'agent', ${userId})`;
  });

  it("validates agent public keys, status, verification consistency and metadata bounds", async () => {
    await rejects(sql`UPDATE agents SET public_key = 'not-base58-0OIl', public_key_verified_at = now() WHERE id = ${agentId}`, "agents_public_key_format");
    await rejects(sql`UPDATE agents SET public_key = ${ADDRESS_A} WHERE id = ${agentId}`, "agents_public_key_verified_consistent");
    await rejects(sql`UPDATE agents SET status = 'root' WHERE id = ${agentId}`, "agents_status_valid");
    await rejects(sql`UPDATE agents SET metadata = '[1,2,3]'::jsonb WHERE id = ${agentId}`, "agents_metadata_bounded");
    const huge = JSON.stringify({ blob: "x".repeat(20_000) });
    await rejects(sql`UPDATE agents SET metadata = ${huge}::jsonb WHERE id = ${agentId}`, "agents_metadata_bounded");
    await sql`UPDATE agents SET public_key = ${ADDRESS_A}, public_key_verified_at = now() WHERE id = ${agentId}`;
    const [{ id: second }] = (await sql`
      INSERT INTO agents (organization_id, name, created_by_user_id) VALUES (${orgId}, 'second', ${userId}) RETURNING id
    `) as unknown as [{ id: string }];
    await rejects(
      sql`UPDATE agents SET public_key = ${ADDRESS_A}, public_key_verified_at = now() WHERE id = ${second}`,
      "agents_public_key_unique",
    );
  });

  it("binds API keys to their agent's organization with a composite foreign key", async () => {
    await rejects(insertKey({ organization_id: otherOrgId }), "agent_api_keys_agent_organization_fk");
    await insertKey();
  });

  it("enforces API key format, digest, uniqueness and lifecycle invariants", async () => {
    await rejects(insertKey({ key_prefix: "SHORT" }), "agent_api_keys_prefix_format");
    await rejects(insertKey({ key_digest: "fuse_ak_plaintext_secret" }), "agent_api_keys_digest_format");
    const createdAt = new Date();
    await rejects(insertKey({ created_at: createdAt, expires_at: new Date(createdAt.getTime() - 1000) }), "agent_api_keys_expiry_after_creation");
    await rejects(insertKey({ revoked_at: new Date() }), "agent_api_keys_revocation_consistent");
    await rejects(insertKey({ revoked_at: new Date(), revocation_reason: "lost" }), "agent_api_keys_revocation_reason_valid");
    await insertKey();
    await rejects(insertKey({ key_digest: "b".repeat(64) }), "agent_api_keys_prefix_unique");
    await rejects(insertKey({ key_prefix: "zzzzzzzzzzzz" }), "agent_api_keys_digest_unique");
  });

  it("enforces wallet challenge action binding, expiry window and formats", async () => {
    const base = {
      id: randomUUID(),
      action: "sign_in",
      address: ADDRESS_A,
      nonce: "AbCdEfGh12345678",
      domain: "d",
      uri: "https://d",
      chain_id: "devnet",
      message: "m",
      issued_at: new Date("2026-01-01T00:00:00Z"),
      expires_at: new Date("2026-01-01T00:05:00Z"),
    };
    const insert = (overrides: Record<string, unknown>) =>
      sql`INSERT INTO wallet_challenges ${sql({ ...base, id: randomUUID(), nonce: `N${randomUUID().replaceAll("-", "")}`, ...overrides })}`;
    // An unknown action violates both the enum check and the binding check; either may fire.
    await expect(insert({ action: "transfer" })).rejects.toMatchObject({
      constraint_name: expect.stringMatching(/^wallet_challenges_action_(valid|binding)$/),
    });
    await rejects(insert({ action: "link_wallet" }), "wallet_challenges_action_binding");
    await rejects(insert({ action: "sign_in", user_id: userId }), "wallet_challenges_action_binding");
    await rejects(insert({ action: "associate_agent_key", user_id: userId }), "wallet_challenges_action_binding");
    await rejects(insert({ expires_at: new Date("2026-01-01T01:00:00Z") }), "wallet_challenges_expiry_window");
    await rejects(insert({ expires_at: base.issued_at }), "wallet_challenges_expiry_window");
    await rejects(insert({ nonce: "short" }), "wallet_challenges_nonce_format");
    await rejects(insert({ address: "0x1234" }), "wallet_challenges_address_format");
    await insert({ action: "associate_agent_key", user_id: userId, agent_id: agentId });
    await insert({ nonce: base.nonce });
    await rejects(insert({ nonce: base.nonce }), "wallet_challenges_nonce_unique");
  });

  it("makes wallets globally unique, one primary per user, one wallet per proving challenge", async () => {
    const challenge = async (address: string): Promise<string> => {
      const id = randomUUID();
      await sql`INSERT INTO wallet_challenges ${sql({
        id,
        action: "sign_in",
        address,
        nonce: `N${randomUUID().replaceAll("-", "")}`,
        domain: "d",
        uri: "https://d",
        chain_id: "devnet",
        message: "m",
        issued_at: new Date(),
        expires_at: new Date(Date.now() + 60_000),
      })}`;
      return id;
    };
    const [{ id: otherUser }] = (await sql`INSERT INTO users DEFAULT VALUES RETURNING id`) as unknown as [{ id: string }];
    const first = await challenge(ADDRESS_A);
    await sql`INSERT INTO user_wallets (user_id, address, is_primary, verification_challenge_id, verified_at) VALUES (${userId}, ${ADDRESS_A}, true, ${first}, now())`;
    // Each statement below violates exactly one constraint.
    await rejects(
      sql`INSERT INTO user_wallets (user_id, address, is_primary, verification_challenge_id, verified_at) VALUES (${otherUser}, ${ADDRESS_A}, true, ${await challenge(ADDRESS_A)}, now())`,
      "user_wallets_address_unique",
    );
    await rejects(
      sql`INSERT INTO user_wallets (user_id, address, is_primary, verification_challenge_id, verified_at) VALUES (${userId}, ${ADDRESS_B}, true, ${await challenge(ADDRESS_B)}, now())`,
      "user_wallets_one_primary_per_user",
    );
    await rejects(
      sql`INSERT INTO user_wallets (user_id, address, is_primary, verification_challenge_id, verified_at) VALUES (${userId}, ${ADDRESS_B}, false, ${first}, now())`,
      "user_wallets_challenge_unique",
    );
    await rejects(
      sql`INSERT INTO user_wallets (user_id, address, is_primary, verification_challenge_id, verified_at) VALUES (${userId}, ${ADDRESS_B}, false, ${randomUUID()}, now())`,
      "user_wallets_verification_challenge_id_wallet_challenges_id_fk",
    );
  });

  it("stores session tokens only as SHA-256 hex digests", async () => {
    await rejects(
      sql`INSERT INTO user_sessions (user_id, token_digest, wallet_address, created_at, expires_at)
          VALUES (${userId}, 'fuse_sess_plaintext', ${ADDRESS_A}, now(), now() + interval '1 hour')`,
      "user_sessions_digest_format",
    );
    await rejects(
      sql`INSERT INTO user_sessions (user_id, token_digest, wallet_address, created_at, expires_at)
          VALUES (${userId}, ${DIGEST}, ${ADDRESS_A}, now(), now() - interval '1 hour')`,
      "user_sessions_expiry_after_creation",
    );
  });

  it("refuses to delete an organization that still owns agents", async () => {
    await expect(sql`DELETE FROM organizations WHERE id = ${orgId}`).rejects.toMatchObject({
      constraint_name: "agents_organization_id_organizations_id_fk",
    });
  });

  it("keeps the audit log append-only", async () => {
    const [{ id }] = (await sql`
      INSERT INTO audit_events (organization_id, actor_type, action, outcome) VALUES (${orgId}, 'system', 'test.event', 'success') RETURNING id
    `) as unknown as [{ id: string }];
    await expect(sql`UPDATE audit_events SET action = 'test.tampered' WHERE id = ${id}`).rejects.toThrow(/append-only/);
    await expect(sql`DELETE FROM audit_events WHERE id = ${id}`).rejects.toThrow(/append-only/);
    await rejects(
      sql`INSERT INTO audit_events (actor_type, action, outcome) VALUES ('system', 'NotDotted', 'success')`,
      "audit_events_action_format",
    );
    await rejects(
      sql`INSERT INTO audit_events (actor_type, action, outcome) VALUES ('root', 'test.event', 'success')`,
      "audit_events_actor_type_valid",
    );
  });

  it("maintains updated_at on real changes but not on activity heartbeats", async () => {
    const [original] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM agents WHERE id = ${agentId}`;
    // Writing updated_at alone is not a content change, so the trigger keeps the old value.
    await sql`UPDATE agents SET updated_at = '2020-01-01T00:00:00Z' WHERE id = ${agentId}`;
    const [before] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM agents WHERE id = ${agentId}`;
    expect(before?.updated_at.getTime()).toBe(original?.updated_at.getTime());
    await sql`UPDATE agents SET last_observed_at = now() WHERE id = ${agentId}`;
    const [heartbeat] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM agents WHERE id = ${agentId}`;
    expect(heartbeat?.updated_at.getTime()).toBe(before?.updated_at.getTime());
    await sql`UPDATE agents SET description = 'changed' WHERE id = ${agentId}`;
    const [changed] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM agents WHERE id = ${agentId}`;
    expect(changed!.updated_at.getTime()).toBeGreaterThan(before!.updated_at.getTime());
  });

  describe("Part 2 vault and policy references", () => {
    const vaultRow = (overrides: Record<string, unknown> = {}) => ({
      organization_id: orgId,
      cluster: "localnet",
      program_id: ADDRESS_A,
      address: ADDRESS_B,
      owner_wallet: ADDRESS_A,
      vault_index: "1",
      mint: ADDRESS_A,
      token_account: ADDRESS_B,
      label: "Treasury",
      created_by_user_id: userId,
      ...overrides,
    });

    it("stores u64 values exactly and rejects values outside the u64 range", async () => {
      await sql`INSERT INTO vaults ${sql(vaultRow({ vault_index: "18446744073709551615" }))}`;
      const [row] = await sql<{ vault_index: string }[]>`SELECT vault_index FROM vaults`;
      expect(row?.vault_index).toBe("18446744073709551615"); // NUMERIC returned as an exact string
      await rejects(sql`INSERT INTO vaults ${sql(vaultRow({ address: "8".repeat(40), vault_index: "18446744073709551616" }))}`, "vaults_vault_index_u64");
      await rejects(sql`INSERT INTO vaults ${sql(vaultRow({ address: "9".repeat(40), vault_index: "-1" }))}`, "vaults_vault_index_u64");
      await rejects(sql`INSERT INTO vaults ${sql(vaultRow({ address: "7".repeat(40), cluster: "mainnet-beta" }))}`, "vaults_cluster_valid");
      await rejects(sql`INSERT INTO vaults ${sql(vaultRow({ vault_index: "2" }))}`, "vaults_chain_address_unique");
    });

    it("binds policies to the same organization as both their vault and their agent", async () => {
      const [{ id: vaultId }] = (await sql`INSERT INTO vaults ${sql(vaultRow())} RETURNING id`) as unknown as [{ id: string }];
      const [{ id: foreignAgent }] = (await sql`
        INSERT INTO agents (organization_id, name, created_by_user_id) VALUES (${otherOrgId}, 'foreign', ${userId}) RETURNING id
      `) as unknown as [{ id: string }];
      const policy = (overrides: Record<string, unknown>) => ({
        organization_id: orgId, vault_id: vaultId, agent_id: agentId, address: ADDRESS_A, agent_signer: ADDRESS_B, created_by_user_id: userId, ...overrides,
      });
      await rejects(sql`INSERT INTO policies ${sql(policy({ agent_id: foreignAgent }))}`, "policies_agent_organization_fk");
      await rejects(sql`INSERT INTO policies ${sql(policy({ organization_id: otherOrgId, agent_id: foreignAgent }))}`, "policies_vault_organization_fk");
      const [{ id: policyId }] = (await sql`INSERT INTO policies ${sql(policy({}))} RETURNING id`) as unknown as [{ id: string }];

      const snapshot = {
        policy_id: policyId, observed_slot: "10", status: "active", policy_version: 1, max_per_payment: "10", daily_limit: "25",
        lifetime_limit: "100", valid_from: "0", valid_until: "9223372036854775807", recipient_mode: "allowlist", allowlist: [ADDRESS_A],
        day_index: "0", spent_in_day: "0", lifetime_spent: "0", payment_count: "0",
      };
      const [{ id: snapshotId }] = (await sql`INSERT INTO policy_snapshots ${sql(snapshot)} RETURNING id`) as unknown as [{ id: string }];
      await expect(sql`UPDATE policy_snapshots SET lifetime_spent = 0 WHERE id = ${snapshotId}`).rejects.toThrow(/append-only/);
      await expect(sql`DELETE FROM policy_snapshots WHERE id = ${snapshotId}`).rejects.toThrow(/append-only/);
      await rejects(sql`INSERT INTO policy_snapshots ${sql({ ...snapshot, spent_in_day: "18446744073709551616" })}`, "policy_snapshots_spent_u64");
      await rejects(sql`INSERT INTO policy_snapshots ${sql({ ...snapshot, allowlist: Array.from({ length: 11 }, () => ADDRESS_A) })}`, "policy_snapshots_allowlist_bounded");
    });
  });

  describe("Part 3 transaction integrity", () => {
    const HEX = "a".repeat(64);
    let vaultId: string;
    const request = (overrides: Record<string, unknown> = {}) => ({
      organization_id: orgId, agent_id: agentId, vault_id: vaultId, idempotency_key: "k-1", payment_id: HEX, agent_signer: ADDRESS_A, policy_address: ADDRESS_B,
      recipient: ADDRESS_A, recipient_token_account: ADDRESS_B, mint: ADDRESS_A, amount: "5", purpose: "p",
      intent_hash: HEX, state: "AWAITING_SIGNATURE", created_at: new Date(), ...overrides,
    });
    beforeEach(async () => {
      [{ id: vaultId }] = (await sql`INSERT INTO vaults ${sql({ organization_id: orgId, cluster: "localnet", program_id: ADDRESS_A, address: ADDRESS_B, owner_wallet: ADDRESS_A, vault_index: "1", mint: ADDRESS_A, token_account: ADDRESS_B, label: "V", created_by_user_id: userId })} RETURNING id`) as unknown as [{ id: string }];
    });

    it("never stores CONFIRMED without observed evidence or BLOCKED without a reason", async () => {
      await rejects(sql`INSERT INTO transaction_requests ${sql(request({ state: "CONFIRMED" }))}`, "transaction_requests_confirmed_has_evidence");
      await rejects(sql`INSERT INTO transaction_requests ${sql(request({ state: "BLOCKED" }))}`, "transaction_requests_blocked_has_reason");
      await rejects(sql`INSERT INTO transaction_requests ${sql(request({ amount: "0" }))}`, "transaction_requests_amount_positive_u64");
      await rejects(sql`INSERT INTO transaction_requests ${sql(request({ amount: "18446744073709551616" }))}`, "transaction_requests_amount_positive_u64");
      await rejects(sql`INSERT INTO transaction_requests ${sql(request({ state: "DONE" }))}`, "transaction_requests_state_valid");
      await sql`INSERT INTO transaction_requests ${sql(request())}`;
      await rejects(sql`INSERT INTO transaction_requests ${sql(request({ payment_id: "b".repeat(64) }))}`, "transaction_requests_agent_idempotency_unique");
      await rejects(sql`INSERT INTO transaction_requests ${sql(request({ idempotency_key: "k-2" }))}`, "transaction_requests_vault_payment_unique");
    });

    it("regression: an attempt may expire unsigned, but signed states require the signature and exact bytes", async () => {
      const [{ id: requestId }] = (await sql`INSERT INTO transaction_requests ${sql(request())} RETURNING id`) as unknown as [{ id: string }];
      const attempt = (n: number, overrides: Record<string, unknown>) => ({
        request_id: requestId, attempt_number: n, message_base64: "AA==", message_hash: HEX, blockhash: ADDRESS_A, last_valid_block_height: "10", created_at: new Date(), ...overrides,
      });
      await sql`INSERT INTO transaction_attempts ${sql(attempt(1, { state: "expired" }))}`; // expired before signing: allowed
      for (const state of ["signed", "submitted", "confirmed", "failed", "unknown"]) {
        await rejects(sql`INSERT INTO transaction_attempts ${sql(attempt(2, { state }))}`, "transaction_attempts_signed_has_bytes");
      }
      const signature = "5".repeat(88);
      const [{ id: attemptId }] = (await sql`INSERT INTO transaction_attempts ${sql(attempt(2, { state: "submitted", signature, signed_transaction_base64: "AA==" }))} RETURNING id`) as unknown as [{ id: string }];
      await rejects(sql`INSERT INTO transaction_confirmations ${sql({ attempt_id: attemptId, signature, slot: "1", commitment: "confirmed", succeeded: true, receipt_verified: false, observed_at: new Date() })}`, "transaction_confirmations_success_verified");
      const [{ id: confirmationId }] = (await sql`INSERT INTO transaction_confirmations ${sql({ attempt_id: attemptId, signature, slot: "1", commitment: "confirmed", succeeded: true, receipt_verified: true, observed_at: new Date() })} RETURNING id`) as unknown as [{ id: string }];
      await expect(sql`UPDATE transaction_confirmations SET succeeded = false WHERE id = ${confirmationId}`).rejects.toThrow(/append-only/);
      await rejects(sql`INSERT INTO transaction_confirmations ${sql({ attempt_id: attemptId, signature: "6".repeat(88), slot: "2", commitment: "confirmed", succeeded: false, receipt_verified: false, observed_at: new Date() })}`, "transaction_confirmations_attempt_unique");
    });
  });
});
