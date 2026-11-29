/**
 * Minimal adapter for injected Solana wallets (Phantom, Solflare, Backpack).
 * Fuse only ever asks the wallet to sign messages; it never sees a private key.
 */
interface InjectedProvider {
  publicKey?: { toString(): string } | null;
  isConnected?: boolean;
  connect(opts?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: { toString(): string } } | void>;
  disconnect?(): Promise<void>;
  signMessage(message: Uint8Array, display?: string): Promise<{ signature: Uint8Array } | Uint8Array>;
}

export interface WalletOption {
  name: string;
  provider: InjectedProvider;
}

type W = Window & {
  phantom?: { solana?: InjectedProvider };
  solflare?: InjectedProvider & { isSolflare?: boolean };
  backpack?: InjectedProvider;
  solana?: InjectedProvider & { isPhantom?: boolean };
};

export function detectWallets(): WalletOption[] {
  const w = window as W;
  const out: WalletOption[] = [];
  const phantom = w.phantom?.solana ?? (w.solana?.isPhantom ? w.solana : undefined);
  if (phantom) out.push({ name: "Phantom", provider: phantom });
  if (w.solflare?.isSolflare) out.push({ name: "Solflare", provider: w.solflare });
  if (w.backpack) out.push({ name: "Backpack", provider: w.backpack });
  if (!out.length && w.solana) out.push({ name: "Solana wallet", provider: w.solana });
  return out;
}

export interface ConnectedWallet {
  name: string;
  address: string;
  signBytes: (bytes: Uint8Array) => Promise<Uint8Array>;
  disconnect: () => Promise<void>;
}

export async function connectWallet(opt: WalletOption): Promise<ConnectedWallet> {
  const res = await opt.provider.connect();
  const pk = (res && "publicKey" in res ? res.publicKey : opt.provider.publicKey)?.toString();
  if (!pk) throw new Error(`${opt.name} did not return a public key.`);
  return {
    name: opt.name,
    address: pk,
    signBytes: async (bytes) => {
      const r = await opt.provider.signMessage(bytes, "utf8");
      const sig = r instanceof Uint8Array ? r : r.signature;
      return new Uint8Array(sig);
    },
    disconnect: async () => {
      await opt.provider.disconnect?.();
    },
  };
}

/** Reconnects silently when the user already trusted this site. */
export async function reconnectTrusted(name: string): Promise<ConnectedWallet | null> {
  const opt = detectWallets().find((w) => w.name === name);
  if (!opt) return null;
  try {
    await opt.provider.connect({ onlyIfTrusted: true });
    return opt.provider.publicKey ? connectWallet(opt) : null;
  } catch {
    return null;
  }
}
