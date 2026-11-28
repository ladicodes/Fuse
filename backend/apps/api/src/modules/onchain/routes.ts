import { formatBaseUnits } from "@fuse/shared";
import { z } from "zod";
import type { RouteContext, ZodApp } from "../../app-types.js";
import type { Vault } from "../../db/schema.js";
import type { Allowance } from "../../blockchain/allowance.js";
import type { PolicyState } from "../../blockchain/chain.js";
import { agentOf, userOf } from "../../plugins/authentication.js";
import { envelope, idParams, positiveBaseUnits, solanaAddress, signerAddress, standardErrors, toIso, unixSeconds, uuid } from "../../shared/schemas.js";
import type { LivePolicy } from "./vaults.js";

const userSecurity = [{ userSession: [] }];
const s = (value: bigint) => value.toString();

// ------------------------------------------------------------------ schemas & views

export const adminTransactionSchema = z.object({
  id: z.uuid(),
  kind: z.string(),
  state: z.enum(["prepared", "submitted", "confirmed", "failed", "expired", "unknown"]),
  effective: z.boolean().describe("True only after on-chain confirmation was observed"),
  vaultId: z.uuid(),
  policyId: z.uuid().nullable(),
  signer: z.string().describe("Wallet that must sign (the vault owner wallet)"),
  messageBase64: z.string().describe("Compiled transaction message bytes to sign (signMessage)"),
  transactionBase64: z.string().nullable().describe("Unsigned wire transaction for wallet signTransaction (only in prepare responses)"),
  lastValidBlockHeight: z.string(),
  signature: z.string().nullable(),
  confirmedSlot: z.string().nullable(),
  error: z.record(z.string(), z.unknown()).nullable(),
  parameters: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  submittedAt: z.string().nullable(),
  resolvedAt: z.string().nullable(),
});

const vaultSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  label: z.string(),
  cluster: z.string(),
  programId: z.string(),
  address: z.string(),
  ownerWallet: z.string(),
  vaultIndex: z.string(),
  mint: z.string(),
  tokenAccount: z.string(),
  onchainState: z.enum(["pending", "active", "failed"]).describe("Whether vault creation has been confirmed on-chain"),
  statusCache: z.enum(["active", "paused"]).nullable().describe("Cached; use GET /vaults/:id for live status"),
  createdAt: z.string(),
});
const vaultView = (vault: Vault) => ({
  id: vault.id,
  organizationId: vault.organizationId,
  label: vault.label,
  cluster: vault.cluster,
  programId: vault.programId,
  address: vault.address,
  ownerWallet: vault.ownerWallet,
  vaultIndex: vault.vaultIndex,
  mint: vault.mint,
  tokenAccount: vault.tokenAccount,
  onchainState: vault.onchainState,
  statusCache: vault.statusCache,
  createdAt: toIso(vault.createdAt),
});

const allowanceSchema = z.object({
  asOfUnixTimestamp: z.string(),
  dayIndex: z.string(),
  spentToday: z.string(),
  remainingDaily: z.string(),
  remainingLifetime: z.string(),
  maxPayableNow: z.string(),
  dailyWindowResetsAt: z.string().describe("Next 00:00:00 UTC (fixed UTC-day window, not rolling)"),
  blockedReason: z.string().nullable(),
});
export const allowanceView = (a: Allowance) => ({
  asOfUnixTimestamp: s(a.asOfUnixTimestamp),
  dayIndex: s(a.dayIndex),
  spentToday: formatBaseUnits(a.spentToday),
  remainingDaily: formatBaseUnits(a.remainingDaily),
  remainingLifetime: formatBaseUnits(a.remainingLifetime),
  maxPayableNow: formatBaseUnits(a.maxPayableNow),
  dailyWindowResetsAt: s(a.dailyWindowResetsAt),
  blockedReason: a.blockedReason,
});

const onChainPolicySchema = z.object({
  status: z.enum(["active", "paused", "revoked"]),
  policyVersion: z.number().int(),
  maxPerPayment: z.string(),
  dailyLimit: z.string(),
  lifetimeLimit: z.string(),
  validFrom: z.string(),
  validUntil: z.string(),
  recipientMode: z.enum(["allowlist", "unrestricted"]),
  allowlist: z.array(z.string()),
  spentInDay: z.string(),
  lifetimeSpent: z.string(),
  paymentCount: z.string(),
});
const onChainPolicyView = (p: PolicyState) => ({
  status: p.status,
  policyVersion: p.policyVersion,
  maxPerPayment: formatBaseUnits(p.maxPerPayment),
  dailyLimit: formatBaseUnits(p.dailyLimit),
  lifetimeLimit: formatBaseUnits(p.lifetimeLimit),
  validFrom: s(p.validFrom),
  validUntil: s(p.validUntil),
  recipientMode: p.recipientMode,
  allowlist: p.allowlist,
  spentInDay: formatBaseUnits(p.spentInDay),
  lifetimeSpent: formatBaseUnits(p.lifetimeSpent),
  paymentCount: s(p.paymentCount),
});

export const policySchema = z.object({
  id: z.uuid(),
  vaultId: z.uuid(),
  agentId: z.uuid(),
  address: z.string(),
  agentSigner: z.string(),
  onchainState: z.enum(["pending", "active", "failed"]).describe("Whether delegation has been confirmed on-chain"),
  chainAvailable: z.boolean(),
  onChain: onChainPolicySchema.nullable().describe("Authoritative on-chain policy, read live"),
  allowance: allowanceSchema.nullable(),
  createdAt: z.string(),
});
export const policyView = (live: LivePolicy) => ({
  id: live.policy.id,
  vaultId: live.policy.vaultId,
  agentId: live.policy.agentId,
  address: live.policy.address,
  agentSigner: live.policy.agentSigner,
  onchainState: live.policy.onchainState,
  chainAvailable: live.chainAvailable,
  onChain: live.onChain === null ? null : onChainPolicyView(live.onChain),
  allowance: live.allowance === null ? null : allowanceView(live.allowance),
  createdAt: toIso(live.policy.createdAt),
});

const policyConfigBody = z.object({
  maxPerPayment: positiveBaseUnits,
  dailyLimit: positiveBaseUnits,
  lifetimeLimit: positiveBaseUnits,
  validFrom: unixSeconds.optional(),
  validUntil: unixSeconds.nullable().optional().describe("Exclusive; null/omitted = no expiry"),
  recipientMode: z.enum(["allowlist", "unrestricted"]),
  allowlist: z.array(solanaAddress).max(10).describe("Recipient AUTHORITIES (wallets), not token accounts"),
});

const preparedResponse = envelope(adminTransactionSchema);

export function registerOnchainRoutes(app: ZodApp, ctx: RouteContext): void {
  const { services, guards } = ctx;
  const preHandler = guards.requireUser;
  const onchain = services.onchain;

  app.post(
    "/api/v1/vaults",
    {
      schema: {
        tags: ["vaults"],
        summary: "Prepare vault creation (owner wallet must sign)",
        security: userSecurity,
        body: z.object({ organizationId: uuid, label: z.string().trim().min(1).max(100), mint: solanaAddress, ownerWallet: signerAddress }),
        response: { 201: envelope(z.object({ vault: vaultSchema, adminTransaction: adminTransactionSchema })), ...standardErrors },
      },
      preHandler,
    },
    async (request, reply) => {
      const result = await onchain.vaults.prepareCreate(userOf(request), request.body, request.id);
      return reply.status(201).send({ data: { vault: vaultView(result.vault), adminTransaction: result.adminTransaction } });
    },
  );

  app.get(
    "/api/v1/vaults",
    {
      schema: { tags: ["vaults"], summary: "List vaults (cached references)", security: userSecurity, querystring: z.object({ organizationId: uuid }), response: { 200: envelope(z.array(vaultSchema)), ...standardErrors } },
      preHandler,
    },
    async (request) => ({ data: (await onchain.vaults.list(userOf(request), request.query.organizationId)).map(vaultView) }),
  );

  app.get(
    "/api/v1/vaults/:id",
    {
      schema: {
        tags: ["vaults"],
        summary: "Vault with live on-chain state",
        security: userSecurity,
        params: idParams,
        response: {
          200: envelope(
            z.object({
              vault: vaultSchema,
              chainAvailable: z.boolean(),
              onChain: z.object({ status: z.enum(["active", "paused"]), owner: z.string(), mint: z.string(), tokenAccount: z.string(), delegationCount: z.number().int() }).nullable(),
              balance: z.string().nullable(),
            }),
          ),
          ...standardErrors,
        },
      },
      preHandler,
    },
    async (request) => {
      const live = await onchain.vaults.getLive(userOf(request), request.params.id);
      return {
        data: {
          vault: vaultView(live.vault),
          chainAvailable: live.chainAvailable,
          onChain: live.onChain === null ? null : { status: live.onChain.status, owner: live.onChain.owner, mint: live.onChain.mint, tokenAccount: live.onChain.tokenAccount, delegationCount: live.onChain.delegationCount },
          balance: live.balance === null ? null : formatBaseUnits(live.balance),
        },
      };
    },
  );

  app.get(
    "/api/v1/vaults/:id/balance",
    {
      schema: {
        tags: ["vaults"],
        summary: "Authoritative on-chain vault balance",
        security: userSecurity,
        params: idParams,
        response: { 200: envelope(z.object({ vaultId: z.uuid(), mint: z.string(), amount: z.string(), asOfSlot: z.string() })), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const result = await onchain.vaults.balance(userOf(request), request.params.id);
      return { data: { vaultId: result.vault.id, mint: result.vault.mint, amount: formatBaseUnits(result.amount), asOfSlot: s(result.slot) } };
    },
  );

  app.post(
    "/api/v1/vaults/:id/deposit/prepare",
    {
      schema: { tags: ["vaults"], summary: "Prepare a deposit from the owner wallet", security: userSecurity, params: idParams, body: z.object({ amount: positiveBaseUnits, sourceTokenAccount: solanaAddress.optional() }), response: { 201: preparedResponse, ...standardErrors } },
      preHandler,
    },
    async (request, reply) => reply.status(201).send({ data: await onchain.vaults.prepareDeposit(userOf(request), request.params.id, request.body, request.id) }),
  );

  app.post(
    "/api/v1/vaults/:id/withdraw/prepare",
    {
      schema: {
        tags: ["vaults"],
        summary: "Prepare an owner withdrawal",
        security: userSecurity,
        params: idParams,
        body: z.object({ amount: positiveBaseUnits, destination: solanaAddress.optional().describe("Wallet; its associated token account receives funds (default: owner wallet)"), destinationTokenAccount: solanaAddress.optional() }),
        response: { 201: preparedResponse, ...standardErrors },
      },
      preHandler,
    },
    async (request, reply) => reply.status(201).send({ data: await onchain.vaults.prepareWithdraw(userOf(request), request.params.id, request.body, request.id) }),
  );

  for (const action of ["pause", "resume"] as const) {
    app.post(
      `/api/v1/vaults/:id/${action}/prepare`,
      {
        schema: { tags: ["vaults"], summary: `Prepare vault ${action} (owner wallet signs)`, security: userSecurity, params: idParams, response: { 201: preparedResponse, ...standardErrors } },
        preHandler,
      },
      async (request, reply) => reply.status(201).send({ data: await onchain.vaults.prepareVaultStatus(userOf(request), request.params.id, action, request.id) }),
    );
  }

  app.get(
    "/api/v1/vaults/:id/policies",
    {
      schema: { tags: ["policies"], summary: "Delegations of a vault with live on-chain policy and allowance", security: userSecurity, params: idParams, response: { 200: envelope(z.array(policySchema)), ...standardErrors } },
      preHandler,
    },
    async (request) => ({ data: (await onchain.vaults.listPolicies(userOf(request), request.params.id)).map(policyView) }),
  );

  app.post(
    "/api/v1/vaults/:id/policies/prepare",
    {
      schema: {
        tags: ["policies"],
        summary: "Prepare agent delegation with a spending policy (owner wallet signs)",
        security: userSecurity,
        params: idParams,
        body: policyConfigBody.extend({ agentId: uuid }),
        response: { 201: envelope(z.object({ policy: z.object({ id: z.uuid(), address: z.string(), agentSigner: z.string(), onchainState: z.string() }), adminTransaction: adminTransactionSchema })), ...standardErrors },
      },
      preHandler,
    },
    async (request, reply) => {
      const result = await onchain.vaults.prepareDelegate(userOf(request), request.params.id, request.body, request.id);
      return reply.status(201).send({ data: { policy: { id: result.policy.id, address: result.policy.address, agentSigner: result.policy.agentSigner, onchainState: result.policy.onchainState }, adminTransaction: result.adminTransaction } });
    },
  );

  app.get(
    "/api/v1/policies/:id",
    { schema: { tags: ["policies"], summary: "Policy with live on-chain state", security: userSecurity, params: idParams, response: { 200: envelope(policySchema), ...standardErrors } }, preHandler },
    async (request) => ({ data: policyView(await onchain.vaults.getPolicy(userOf(request), request.params.id)) }),
  );

  app.get(
    "/api/v1/policies/:id/usage",
    {
      schema: {
        tags: ["policies"],
        summary: "Spending usage and remaining allowance (live)",
        security: userSecurity,
        params: idParams,
        response: { 200: envelope(z.object({ policyId: z.uuid(), chainAvailable: z.boolean(), counters: onChainPolicySchema.nullable(), allowance: allowanceSchema.nullable() })), ...standardErrors },
      },
      preHandler,
    },
    async (request) => {
      const live = await onchain.vaults.getPolicy(userOf(request), request.params.id);
      return { data: { policyId: live.policy.id, chainAvailable: live.chainAvailable, counters: live.onChain === null ? null : onChainPolicyView(live.onChain), allowance: live.allowance === null ? null : allowanceView(live.allowance) } };
    },
  );

  app.patch(
    "/api/v1/policies/:id/prepare",
    { schema: { tags: ["policies"], summary: "Prepare a policy update (never resets counters)", security: userSecurity, params: idParams, body: policyConfigBody, response: { 201: preparedResponse, ...standardErrors } }, preHandler },
    async (request, reply) => reply.status(201).send({ data: await onchain.vaults.prepareUpdate(userOf(request), request.params.id, request.body, request.id) }),
  );

  for (const action of ["pause", "resume", "revoke"] as const) {
    app.post(
      `/api/v1/policies/:id/${action}/prepare`,
      {
        schema: {
          tags: ["policies"],
          summary: action === "revoke" ? "Prepare TERMINAL on-chain revocation of the agent's authority" : `Prepare agent ${action}`,
          security: userSecurity,
          params: idParams,
          response: { 201: preparedResponse, ...standardErrors },
        },
        preHandler,
      },
      async (request, reply) => reply.status(201).send({ data: await onchain.vaults.preparePolicyStatus(userOf(request), request.params.id, action, request.id) }),
    );
  }

  app.post(
    "/api/v1/admin-transactions/:id/submit",
    {
      schema: {
        tags: ["vaults"],
        summary: "Submit the owner-signed transaction",
        description: "Provide `signedTransaction` (base64 wire transaction from wallet signTransaction) or `signature` (base58, over messageBase64). The message must be byte-identical to the prepared one.",
        security: userSecurity,
        params: idParams,
        body: z.object({ signature: z.string().min(64).max(100).optional(), signedTransaction: z.string().min(1).max(4096).optional() }).refine((b) => (b.signature === undefined) !== (b.signedTransaction === undefined), "Provide exactly one of signature or signedTransaction"),
        response: { 200: envelope(adminTransactionSchema), ...standardErrors },
      },
      preHandler,
    },
    async (request) => ({ data: await services.adminTransactions.submit(userOf(request), request.params.id, request.body, request.id) }),
  );

  app.get(
    "/api/v1/admin-transactions/:id",
    {
      schema: { tags: ["vaults"], summary: "Admin transaction status (checks the chain when pending)", security: userSecurity, params: idParams, response: { 200: envelope(adminTransactionSchema), ...standardErrors } },
      preHandler,
    },
    async (request) => ({ data: await services.adminTransactions.get(userOf(request), request.params.id, { refresh: true }) }),
  );

  // ------------------------------------------------------------------ agent-facing

  app.get(
    "/api/v1/agent/policies",
    {
      schema: {
        tags: ["agent"],
        summary: "The calling agent's delegations with live policy and remaining allowance",
        security: [{ agentApiKey: [] }],
        response: { 200: envelope(z.array(policySchema.extend({ vault: z.object({ id: z.uuid(), address: z.string(), mint: z.string(), label: z.string() }) }))), ...standardErrors },
      },
      preHandler: guards.requireAgent,
    },
    async (request) => {
      const rows = await onchain.vaults.agentPolicies(agentOf(request));
      return { data: rows.map((row) => ({ ...policyView(row), vault: { id: row.vault.id, address: row.vault.address, mint: row.vault.mint, label: row.vault.label } })) };
    },
  );
}

