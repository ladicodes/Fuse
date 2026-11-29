import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Check, Loader2, LogOut, Wallet, X } from "lucide-react";
import { ADDR, randomSignature } from "../lib/addresses";
import { short } from "../lib/format";
import { useStore } from "../state/store";
import { Button, cx } from "./ui";

const KEY = "fuse.demoWallet.v1";
const WALLETS = ["Phantom", "Solflare", "Backpack"] as const;

interface WalletState {
  name: string;
  address: string;
}

interface Ctx {
  wallet: WalletState | null;
  open: () => void;
  disconnect: () => void;
}

const WalletContext = createContext<Ctx | null>(null);

function loadWallet(): WalletState | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as WalletState) : null;
  } catch {
    return null;
  }
}

export function DemoWalletProvider({ children }: { children: ReactNode }) {
  const [wallet, setWallet] = useState<WalletState | null>(loadWallet);
  // The live console has its own real-wallet sign-in; don't cover it with the demo flow.
  const [modal, setModal] = useState(() => !loadWallet() && !window.location.pathname.startsWith("/console/live"));

  useEffect(() => {
    try {
      if (wallet) localStorage.setItem(KEY, JSON.stringify(wallet));
      else localStorage.removeItem(KEY);
    } catch {
      /* storage unavailable */
    }
  }, [wallet]);

  return (
    <WalletContext.Provider value={{ wallet, open: () => setModal(true), disconnect: () => { setWallet(null); setModal(true); } }}>
      {children}
      {modal && <ConnectFlow onDone={(w) => { setWallet(w); setModal(false); }} onClose={wallet ? () => setModal(false) : undefined} />}
    </WalletContext.Provider>
  );
}

export function useDemoWallet() {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error("useDemoWallet must be used inside DemoWalletProvider");
  return ctx;
}

/** Header button: shows the connected demo wallet or opens the connect flow. */
export function WalletButton() {
  const { wallet, open, disconnect } = useDemoWallet();
  if (!wallet)
    return (
      <Button variant="primary" onClick={open}>
        <Wallet className="size-4" /> Connect
      </Button>
    );
  return (
    <span className="inline-flex h-9 items-center gap-2 rounded-full border border-line-strong pl-3 pr-1 text-sm">
      <span className="size-1.5 rounded-full bg-ok" />
      <span className="font-mono text-xs">{short(wallet.address)}</span>
      <button onClick={disconnect} aria-label="Disconnect wallet" title="Disconnect" className="grid size-7 place-items-center rounded-full text-muted hover:bg-raised hover:text-fg">
        <LogOut className="size-3.5" />
      </button>
    </span>
  );
}

const STEPS = [
  { title: "Connect wallet", body: "Approve the connection request in your wallet." },
  { title: "Create vault", body: "Sign initialize_vault. The program derives the vault PDA from your key." },
  { title: "Deposit USDC", body: "Sign deposit: 10,000 USDC from your wallet into the vault." },
  { title: "Delegate agent key", body: "Sign set_agent. The agent can request payments but never withdraw." },
  { title: "Set spending policy", body: "Sign update_policy: 100 USDC/day, 10 USDC/tx, 3 approved APIs." },
];

function ConnectFlow({ onDone, onClose }: { onDone: (w: WalletState) => void; onClose?: () => void }) {
  const { dispatch } = useStore();
  const [name, setName] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [sigs, setSigs] = useState<string[]>([]);
  const done = step >= STEPS.length;

  function sign() {
    setBusy(true);
    setTimeout(() => {
      setSigs((s) => [...s, randomSignature()]);
      if (step === 1) dispatch({ type: "resetActivity" });
      setStep((s) => s + 1);
      setBusy(false);
    }, 900 + Math.random() * 500);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4" role="dialog" aria-modal="true" aria-label="Connect wallet">
      <div className="absolute inset-0 bg-fg/50" onClick={onClose} />
      <div className="relative w-full max-w-md overflow-hidden rounded-card border border-line bg-surface shadow-card">
        <header className="flex items-center justify-between border-b border-line px-5 py-4">
          <div>
            <p className="text-base font-semibold">{name ? "Set up your Fuse vault" : "Connect a wallet"}</p>
            <p className="text-xs text-muted">Demo mode · devnet simulation, no real funds</p>
          </div>
          {onClose && (
            <button onClick={onClose} aria-label="Close" className="grid size-8 place-items-center rounded-full text-muted hover:bg-raised">
              <X className="size-4" />
            </button>
          )}
        </header>

        {!name ? (
          <ul className="flex flex-col gap-2 p-5">
            {WALLETS.map((w) => (
              <li key={w}>
                <button
                  onClick={() => setName(w)}
                  className="flex h-12 w-full items-center gap-3 rounded-xl border border-line px-4 text-left text-sm hover:border-line-strong hover:bg-raised"
                >
                  <Wallet className="size-4 text-fuse-ink" />
                  <span className="flex-1 font-medium">{w}</span>
                  <span className="text-xs text-faint">Demo</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {!name && (
          <p className="border-t border-line px-5 py-3 text-xs text-muted">
            Have a real wallet?{" "}
            <a href="/console/live" className="font-medium text-fg underline">
              Use the live devnet console
            </a>
            .
          </p>
        )}
        {!name ? null : (
          <div className="p-5">
            <ol className="flex flex-col gap-3">
              {STEPS.map((s, i) => (
                <li key={s.title} className={cx("flex gap-3", i > step && "opacity-50")}>
                  <span
                    className={cx(
                      "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border text-xs",
                      i < step ? "border-ok bg-ok text-surface" : i === step ? "border-fuse-ink text-fuse-ink" : "border-line-strong text-faint",
                    )}
                  >
                    {i < step ? <Check className="size-3.5" /> : i === step && busy ? <Loader2 className="size-3.5 animate-spin" /> : i + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{s.title}</p>
                    {i === step && <p className="text-xs text-muted">{s.body}</p>}
                    {sigs[i] && <p className="truncate font-mono text-xs text-faint">{i === 0 ? `${name}: ${short(ADDR.owner)}` : `tx ${short(sigs[i])}`}</p>}
                  </div>
                </li>
              ))}
            </ol>
            <div className="mt-5 flex justify-end">
              {done ? (
                <Button variant="primary" onClick={() => onDone({ name, address: ADDR.owner })}>
                  Open console
                </Button>
              ) : (
                <Button variant="primary" onClick={sign} disabled={busy}>
                  {busy ? <Loader2 className="size-4 animate-spin" /> : <Wallet className="size-4" />}
                  {busy ? "Waiting for wallet…" : step === 0 ? `Approve in ${name}` : "Sign transaction"}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
