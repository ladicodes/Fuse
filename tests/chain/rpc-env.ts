/**
 * Real-RPC helpers for tests and demonstrations: airdrops, SPL token setup and confirmed
 * transaction sending through `@solana/kit` against a running validator.
 */
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  getInitializeAccount3Instruction,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
  getTokenSize,
  fetchToken,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  type Address,
  airdropFactory,
  appendTransactionMessageInstructions,
  assertIsFullySignedTransaction,
  assertIsTransactionWithinSizeLimit,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Instruction,
  type KeyPairSigner,
  lamports,
  pipe,
  type Rpc,
  type RpcSubscriptions,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type SolanaRpcApi,
  type SolanaRpcSubscriptionsApi,
  type Transaction,
  type TransactionWithBlockhashLifetime,
} from "@solana/kit";

export interface SendOutcome {
  signature: string;
  ok: boolean;
  /** Custom program error code if the transaction failed in an instruction. */
  code: number | null;
  error: string | null;
  logs: string[];
}

export class RpcEnv {
  public readonly rpc: Rpc<SolanaRpcApi>;
  public readonly subscriptions: RpcSubscriptions<SolanaRpcSubscriptionsApi>;
  public payer!: KeyPairSigner;

  public constructor(rpcUrl: string, wsUrl: string) {
    this.rpc = createSolanaRpc(rpcUrl);
    this.subscriptions = createSolanaRpcSubscriptions(wsUrl);
  }

  public static async create(rpcUrl: string, wsUrl: string): Promise<RpcEnv> {
    const env = new RpcEnv(rpcUrl, wsUrl);
    env.payer = await env.wallet(100n);
    return env;
  }

  public async wallet(sol = 5n): Promise<KeyPairSigner> {
    const signer = await generateKeyPairSigner();
    await airdropFactory({ rpc: this.rpc, rpcSubscriptions: this.subscriptions })({
      recipientAddress: signer.address,
      lamports: lamports(sol * 1_000_000_000n),
      commitment: "confirmed",
    });
    return signer;
  }

  public async sign(instructions: Instruction[], feePayer: KeyPairSigner = this.payer): Promise<Transaction & TransactionWithBlockhashLifetime> {
    const { value: blockhash } = await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    return (await signTransactionMessageWithSigners(message)) as Transaction & TransactionWithBlockhashLifetime;
  }

  /** Sends and waits for `confirmed`. Failed transactions are reported, never thrown away. */
  public async submit(transaction: Transaction & TransactionWithBlockhashLifetime): Promise<SendOutcome> {
    const signature = getSignatureFromTransaction(transaction);
    assertIsFullySignedTransaction(transaction);
    assertIsTransactionWithinSizeLimit(transaction);
    try {
      await sendAndConfirmTransactionFactory({ rpc: this.rpc, rpcSubscriptions: this.subscriptions })(transaction, {
        commitment: "confirmed",
        skipPreflight: true,
      });
      return { signature, ok: true, code: null, error: null, logs: await this.logs(signature) };
    } catch {
      return this.outcome(signature);
    }
  }

  public async send(instructions: Instruction[], feePayer?: KeyPairSigner): Promise<SendOutcome> {
    return this.submit(await this.sign(instructions, feePayer));
  }

  public async mustSend(instructions: Instruction[], feePayer?: KeyPairSigner): Promise<SendOutcome> {
    const outcome = await this.send(instructions, feePayer);
    if (!outcome.ok) throw new Error(`transaction ${outcome.signature} failed: ${String(outcome.error)}\n${outcome.logs.join("\n")}`);
    return outcome;
  }

  /** Raw broadcast without waiting (used to race several transactions). */
  public async broadcast(transaction: Transaction): Promise<string> {
    await this.rpc.sendTransaction(getBase64EncodedWireTransaction(transaction), { encoding: "base64", skipPreflight: true }).send();
    return getSignatureFromTransaction(transaction);
  }

  /** Polls the confirmed transaction and reports its real on-chain outcome. */
  public async outcome(signature: string, timeoutMs = 30_000): Promise<SendOutcome> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const tx = await this.rpc
        .getTransaction(signature as never, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" })
        .send();
      if (tx !== null) {
        const err = tx.meta?.err ?? null;
        let code: number | null = null;
        if (err !== null && typeof err === "object" && "InstructionError" in err) {
          const detail = (err as { InstructionError: [number, unknown] }).InstructionError[1];
          if (typeof detail === "object" && detail !== null && "Custom" in detail) code = Number(detail.Custom);
        }
        return {
          signature,
          ok: err === null,
          code,
          error: err === null ? null : JSON.stringify(err, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
          logs: [...(tx.meta?.logMessages ?? [])],
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return { signature, ok: false, code: null, error: "not found (dropped or expired)", logs: [] };
  }

  private async logs(signature: string): Promise<string[]> {
    const tx = await this.rpc.getTransaction(signature as never, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
    return [...(tx?.meta?.logMessages ?? [])];
  }

  public async createMint(authority: Address, decimals = 6): Promise<Address> {
    const mint = await generateKeyPairSigner();
    const space = BigInt(getMintSize());
    const rent = await this.rpc.getMinimumBalanceForRentExemption(space).send();
    await this.mustSend([
      getCreateAccountInstruction({ payer: this.payer, newAccount: mint, lamports: rent, space, programAddress: TOKEN_PROGRAM_ADDRESS }),
      getInitializeMint2Instruction({ mint: mint.address, decimals, mintAuthority: authority }),
    ]);
    return mint.address;
  }

  public async createTokenAccount(mint: Address, owner: Address): Promise<Address> {
    const account = await generateKeyPairSigner();
    const space = BigInt(getTokenSize());
    const rent = await this.rpc.getMinimumBalanceForRentExemption(space).send();
    await this.mustSend([
      getCreateAccountInstruction({ payer: this.payer, newAccount: account, lamports: rent, space, programAddress: TOKEN_PROGRAM_ADDRESS }),
      getInitializeAccount3Instruction({ account: account.address, mint, owner }),
    ]);
    return account.address;
  }

  public async mintTo(mint: Address, authority: KeyPairSigner, destination: Address, amount: bigint): Promise<void> {
    await this.mustSend([getMintToInstruction({ mint, token: destination, mintAuthority: authority, amount })]);
  }

  public async balance(tokenAccount: Address): Promise<bigint> {
    return (await fetchToken(this.rpc, tokenAccount, { commitment: "confirmed" })).data.amount;
  }

  public async exists(address: Address): Promise<boolean> {
    const { value } = await this.rpc.getAccountInfo(address, { commitment: "confirmed", encoding: "base64" }).send();
    return value !== null;
  }
}
