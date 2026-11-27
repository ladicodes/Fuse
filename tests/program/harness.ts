/**
 * Program test harness: the REAL compiled Fuse program (target/deploy/fuse.so) and the real SPL
 * Token program executed by LiteSVM (an in-process Solana VM). Nothing about instruction
 * execution is mocked. Transactions are signed with real Ed25519 keys and sigverify is on.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getCreateAccountInstruction, getTransferSolInstruction } from "@solana-program/system";
import {
  getInitializeAccount3Instruction,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
  getTokenDecoder,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  type Address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  type Instruction,
  type KeyPairSigner,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
  type Transaction,
} from "@solana/kit";
import {
  decodeAgentPolicy,
  decodePaymentReceipt,
  decodeVault,
  derivePaymentId,
  describeProgramError,
  findPolicyAddress,
  findReceiptAddress,
  findVaultAddress,
  findVaultTokenAddress,
  FUSE_PROGRAM_ADDRESS,
  getCreateVaultInstruction,
  getDelegateAgentInstruction,
  getDepositInstruction,
  getPayInstruction,
  type PolicyParamsArgs,
  RecipientMode,
} from "@fuse/program-client";
import { FailedTransactionMetadata, LiteSVM, type TransactionMetadata } from "litesvm";
import { expect } from "vitest";

export const PROGRAM_SO = fileURLToPath(new URL("../../target/deploy/fuse.so", import.meta.url));
export const DAY = 86_400n;
/** 2027-01-15T08:00:00Z — tests run on a controlled clock. */
export const T0 = 1_800_000_000n;
export const TOKEN = 1_000_000n; // 6 decimals: 1 token = 1_000_000 base units

export type SendResult =
  | { ok: true; signature: string; logs: string[]; computeUnits: bigint }
  | { ok: false; index: number | null; code: number | null; name: string; logs: string[] };

export class ProgramEnv {
  public readonly svm: LiteSVM;
  public readonly payer: KeyPairSigner;

  private constructor(svm: LiteSVM, payer: KeyPairSigner) {
    this.svm = svm;
    this.payer = payer;
  }

  public static async create(): Promise<ProgramEnv> {
    if (!existsSync(PROGRAM_SO)) {
      throw new Error(`Missing ${PROGRAM_SO}. Build the program first: npm run program:build`);
    }
    const svm = new LiteSVM();
    svm.addProgramFromFile(FUSE_PROGRAM_ADDRESS, PROGRAM_SO);
    const payer = await generateKeyPairSigner();
    svm.airdrop(payer.address, lamports(100_000_000_000n));
    const env = new ProgramEnv(svm, payer);
    env.setTime(T0);
    return env;
  }

  public setTime(unixTimestamp: bigint): void {
    const clock = this.svm.getClock();
    clock.unixTimestamp = unixTimestamp;
    this.svm.setClock(clock);
  }

  public now(): bigint {
    return this.svm.getClock().unixTimestamp;
  }

  public async wallet(sol = 10n): Promise<KeyPairSigner> {
    const signer = await generateKeyPairSigner();
    this.svm.airdrop(signer.address, lamports(sol * 1_000_000_000n));
    return signer;
  }

  /**
   * Builds and signs a transaction (fee payer defaults to the env payer). Each call expires the
   * current blockhash first, so every transaction is byte-distinct: rejections in tests then come
   * from program logic, never from the runtime's signature deduplication (`AlreadyProcessed`).
   */
  public async sign(
    instructions: Instruction[],
    feePayer: KeyPairSigner = this.payer,
    options: { freshBlockhash?: boolean } = {},
  ): Promise<Transaction> {
    // `freshBlockhash: false` reuses the current blockhash: models transactions signed earlier
    // (pre-signed or racing) that are still within their validity window when they land.
    if (options.freshBlockhash !== false) {
      this.svm.expireBlockhash();
    }
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => this.svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    return signTransactionMessageWithSigners(message);
  }

  public submit(transaction: Transaction): SendResult {
    const result = this.svm.sendTransaction(transaction);
    if (result instanceof FailedTransactionMetadata) {
      const logs = result.meta().logs();
      const err = result.err() as unknown as { index?: number; err?: () => { code?: number } };
      const index = typeof err.index === "number" ? err.index : null;
      const code = ((): number | null => {
        try {
          const inner = err.err?.();
          return typeof inner?.code === "number" ? inner.code : null;
        } catch {
          return null; // not an instruction error (e.g. AlreadyProcessed, BlockhashNotFound)
        }
      })();
      const name = code === null ? String(result.err()) : describeProgramError(code).name;
      return { ok: false, index, code, name, logs };
    }
    const meta: TransactionMetadata = result;
    return { ok: true, signature: meta.signature().toString(), logs: meta.logs(), computeUnits: meta.computeUnitsConsumed() };
  }

  public async send(instructions: Instruction[], feePayer?: KeyPairSigner): Promise<SendResult> {
    return this.submit(await this.sign(instructions, feePayer));
  }

  public async mustSend(instructions: Instruction[], feePayer?: KeyPairSigner): Promise<SendResult & { ok: true }> {
    const result = await this.send(instructions, feePayer);
    if (!result.ok) {
      throw new Error(`transaction failed: ${result.name}\n${result.logs.join("\n")}`);
    }
    return result;
  }

  // ---------------------------------------------------------------- SPL token helpers

  public async createMint(authority: Address, decimals = 6): Promise<Address> {
    const mint = await generateKeyPairSigner();
    const space = BigInt(getMintSize());
    await this.mustSend([
      getCreateAccountInstruction({
        payer: this.payer,
        newAccount: mint,
        lamports: this.svm.minimumBalanceForRentExemption(space),
        space,
        programAddress: TOKEN_PROGRAM_ADDRESS,
      }),
      getInitializeMint2Instruction({ mint: mint.address, decimals, mintAuthority: authority }),
    ]);
    return mint.address;
  }

  public async createTokenAccount(mint: Address, owner: Address): Promise<Address> {
    const account = await generateKeyPairSigner();
    const space = BigInt(getTokenSize());
    await this.mustSend([
      getCreateAccountInstruction({
        payer: this.payer,
        newAccount: account,
        lamports: this.svm.minimumBalanceForRentExemption(space),
        space,
        programAddress: TOKEN_PROGRAM_ADDRESS,
      }),
      getInitializeAccount3Instruction({ account: account.address, mint, owner }),
    ]);
    return account.address;
  }

  public async mintTo(mint: Address, authority: KeyPairSigner, destination: Address, amount: bigint): Promise<void> {
    await this.mustSend([getMintToInstruction({ mint, token: destination, mintAuthority: authority, amount })]);
  }

  public tokenBalance(account: Address): bigint {
    const info = this.svm.getAccount(account);
    if (!info.exists) {
      throw new Error(`token account ${account} does not exist`);
    }
    return getTokenDecoder().decode(info.data).amount;
  }

  public exists(address: Address): boolean {
    const info = this.svm.getAccount(address);
    return info.exists;
  }

  public async fundAddress(address: Address, amount: bigint): Promise<void> {
    await this.mustSend([getTransferSolInstruction({ source: this.payer, destination: address, amount })]);
  }

  // ---------------------------------------------------------------- Fuse account readers

  public vault(address: Address) {
    const info = this.svm.getAccount(address);
    if (!info.exists) throw new Error("vault missing");
    return decodeVault({ ...info, address }).data;
  }

  public policy(address: Address) {
    const info = this.svm.getAccount(address);
    if (!info.exists) throw new Error("policy missing");
    return decodeAgentPolicy({ ...info, address }).data;
  }

  public receipt(address: Address) {
    const info = this.svm.getAccount(address);
    if (!info.exists) return null;
    return decodePaymentReceipt({ data: info.data, programAddress: info.programAddress });
  }
}

// ------------------------------------------------------------------ fixtures

export interface Fixture {
  env: ProgramEnv;
  owner: KeyPairSigner;
  agent: KeyPairSigner;
  mintAuthority: KeyPairSigner;
  mint: Address;
  vaultId: bigint;
  vault: Address;
  vaultToken: Address;
  policy: Address;
  ownerToken: Address;
  /** Allowlisted recipient wallet and its token account. */
  merchant: KeyPairSigner;
  merchantToken: Address;
  /** Not allowlisted. */
  stranger: KeyPairSigner;
  strangerToken: Address;
}

export function policyParams(overrides: Partial<PolicyParamsArgs> = {}, allowlist: Address[] = []): PolicyParamsArgs {
  return {
    maxPerPayment: 10n * TOKEN,
    dailyLimit: 25n * TOKEN,
    lifetimeLimit: 100n * TOKEN,
    validFrom: T0 - DAY,
    validUntil: T0 + 30n * DAY,
    recipientMode: RecipientMode.Allowlist,
    allowlist,
    operations: 1,
    ...overrides,
  };
}

/**
 * Owner creates a vault, deposits `deposit` tokens and delegates `agent` with a 10-token per
 * payment, 25-token daily and 100-token lifetime policy allowlisting `merchant`.
 */
export async function setup(
  options: { deposit?: bigint; policy?: Partial<PolicyParamsArgs>; env?: ProgramEnv } = {},
): Promise<Fixture> {
  const env = options.env ?? (await ProgramEnv.create());
  const owner = await env.wallet();
  const agent = await env.wallet();
  const mintAuthority = await env.wallet();
  const merchant = await env.wallet();
  const stranger = await env.wallet();
  const mint = await env.createMint(mintAuthority.address);
  const vaultId = BigInt(Math.floor(Math.random() * 1_000_000));
  const vault = await findVaultAddress(owner.address, vaultId);
  const vaultToken = await findVaultTokenAddress(vault);
  const policy = await findPolicyAddress(vault, agent.address);

  await env.mustSend(
    [getCreateVaultInstruction({ owner, vault, mint, vaultTokenAccount: vaultToken, vaultId })],
    owner,
  );
  const ownerToken = await env.createTokenAccount(mint, owner.address);
  const merchantToken = await env.createTokenAccount(mint, merchant.address);
  const strangerToken = await env.createTokenAccount(mint, stranger.address);
  const deposit = options.deposit ?? 100n * TOKEN;
  if (deposit > 0n) {
    await env.mintTo(mint, mintAuthority, ownerToken, deposit);
    await env.mustSend(
      [getDepositInstruction({ depositor: owner, vault, mint, vaultTokenAccount: vaultToken, source: ownerToken, amount: deposit })],
      owner,
    );
  }
  await env.mustSend(
    [
      getDelegateAgentInstruction({
        owner,
        vault,
        policy,
        agent: agent.address,
        params: policyParams(options.policy, [merchant.address]),
      }),
    ],
    owner,
  );
  return { env, owner, agent, mintAuthority, mint, vaultId, vault, vaultToken, policy, ownerToken, merchant, merchantToken, stranger, strangerToken };
}

let paymentCounter = 0;
export async function newPaymentId(f: Pick<Fixture, "vault">, key?: string): Promise<Uint8Array> {
  paymentCounter += 1;
  return derivePaymentId({ vault: f.vault, agentId: "agent-under-test", idempotencyKey: key ?? `payment-${String(paymentCounter)}-${String(Date.now())}` });
}

/** A `pay` instruction with every account explicit, so tests can substitute any of them. */
export async function payIx(
  f: Fixture,
  options: {
    amount: bigint;
    paymentId?: Uint8Array;
    agent?: KeyPairSigner;
    payer?: KeyPairSigner;
    vault?: Address;
    policy?: Address;
    mint?: Address;
    vaultToken?: Address;
    recipientToken?: Address;
    receipt?: Address;
    tokenProgram?: Address;
  },
): Promise<{ ix: Instruction; paymentId: Uint8Array; receipt: Address }> {
  const paymentId = options.paymentId ?? (await newPaymentId(f));
  const vault = options.vault ?? f.vault;
  const receipt = options.receipt ?? (await findReceiptAddress(vault, paymentId));
  const agent = options.agent ?? f.agent;
  const ix = getPayInstruction({
    agent,
    payer: options.payer ?? agent,
    vault,
    policy: options.policy ?? (await findPolicyAddress(vault, agent.address)),
    mint: options.mint ?? f.mint,
    vaultTokenAccount: options.vaultToken ?? f.vaultToken,
    recipientTokenAccount: options.recipientToken ?? f.merchantToken,
    receipt,
    tokenProgram: options.tokenProgram ?? TOKEN_PROGRAM_ADDRESS,
    amount: options.amount,
    paymentId,
  });
  return { ix, paymentId, receipt };
}

export interface Snapshot {
  vaultBalance: bigint;
  recipientBalances: bigint[];
  spentInDay: bigint;
  lifetimeSpent: bigint;
  paymentCount: bigint;
  dayIndex: bigint;
}

export function snapshot(f: Fixture, recipients: Address[] = [f.merchantToken, f.strangerToken]): Snapshot {
  const policy = f.env.policy(f.policy);
  return {
    vaultBalance: f.env.tokenBalance(f.vaultToken),
    recipientBalances: recipients.map((account) => f.env.tokenBalance(account)),
    spentInDay: policy.spentInDay,
    lifetimeSpent: policy.lifetimeSpent,
    paymentCount: policy.paymentCount,
    dayIndex: policy.dayIndex,
  };
}

/**
 * Submits a payment expected to fail and asserts the mandatory rejection invariants:
 * the expected error, unchanged vault/recipient balances, unchanged counters, and no receipt.
 */
export async function expectRejectedPayment(
  f: Fixture,
  build: { ix: Instruction; receipt: Address },
  expectedError: string,
  options: { feePayer?: KeyPairSigner; recipients?: Address[] } = {},
): Promise<SendResult & { ok: false }> {
  const before = snapshot(f, options.recipients);
  const receiptExistedBefore = f.env.exists(build.receipt);
  const result = await f.env.send([build.ix], options.feePayer ?? f.agent);
  expect(result.ok, `expected ${expectedError} but payment succeeded`).toBe(false);
  if (result.ok) throw new Error("unreachable");
  expect(result.name, result.logs.join("\n")).toBe(expectedError);
  expect(snapshot(f, options.recipients)).toEqual(before);
  if (!receiptExistedBefore) {
    expect(f.env.exists(build.receipt), "a failed payment must not leave a receipt").toBe(false);
  }
  return result;
}
