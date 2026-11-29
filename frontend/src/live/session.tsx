import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { API_BASE, FuseApi } from "./api";
import { connectWallet, reconnectTrusted, type ConnectedWallet, type WalletOption } from "./wallet";

const TOKEN_KEY = "fuse.live.session";
const WALLET_KEY = "fuse.live.wallet";
const ORG_KEY = "fuse.live.org";

function read(store: Storage, key: string) {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}
function write(store: Storage, key: string, value: string | null) {
  try {
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

interface LiveSession {
  api: FuseApi;
  wallet: ConnectedWallet | null;
  signedIn: boolean;
  orgId: string | null;
  setOrgId: (id: string | null) => void;
  signIn: (opt: WalletOption) => Promise<void>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<LiveSession | null>(null);

export function LiveSessionProvider({ children }: { children: ReactNode }) {
  // Session tokens live in sessionStorage only (never localStorage or URLs).
  const api = useMemo(() => new FuseApi(API_BASE, read(sessionStorage, TOKEN_KEY)), []);
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [signedIn, setSignedIn] = useState(() => api.token !== null);
  const [orgId, setOrg] = useState<string | null>(() => read(sessionStorage, ORG_KEY));

  useEffect(() => {
    const name = read(sessionStorage, WALLET_KEY);
    if (name && api.token) reconnectTrusted(name).then((w) => w && setWallet(w));
  }, [api]);

  const setOrgId = useCallback((id: string | null) => {
    setOrg(id);
    write(sessionStorage, ORG_KEY, id);
  }, []);

  const signIn = useCallback(
    async (opt: WalletOption) => {
      const w = await connectWallet(opt);
      const token = await api.signIn(w.address, w.signBytes);
      write(sessionStorage, TOKEN_KEY, token);
      write(sessionStorage, WALLET_KEY, w.name);
      setWallet(w);
      setSignedIn(true);
    },
    [api],
  );

  const signOut = useCallback(async () => {
    await api.logout().catch(() => undefined);
    await wallet?.disconnect().catch(() => undefined);
    for (const k of [TOKEN_KEY, WALLET_KEY, ORG_KEY]) write(sessionStorage, k, null);
    setWallet(null);
    setSignedIn(false);
    setOrg(null);
  }, [api, wallet]);

  const value = useMemo(() => ({ api, wallet, signedIn, orgId, setOrgId, signIn, signOut }), [api, wallet, signedIn, orgId, setOrgId, signIn, signOut]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLive() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useLive must be used inside LiveSessionProvider");
  return c;
}
