import { useEffect, useState } from "react";
import { Bot, Database, Globe, Server, Zap } from "lucide-react";
import { PageHeader } from "../layouts/ConsoleLayout";
import { Address, Card } from "../components/ui";
import { CLUSTER } from "../live/api";
import { useLive } from "../live/session";

const PROGRAM_ID = "2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9";

type Status = { ai: { configured: boolean; provider: string | null; model: string | null; live: boolean }; research: { firecrawl: boolean; fixtures: boolean } };

export function Integrations() {
  const { api, signedIn } = useLive();
  const [status, setStatus] = useState<Status | null>(null);
  const [apiUp, setApiUp] = useState<boolean | null>(null);

  useEffect(() => {
    api.health().then(() => setApiUp(true), () => setApiUp(false));
    if (signedIn) api.securityStatus().then(setStatus, () => setStatus(null));
  }, [api, signedIn]);

  const unknown = signedIn ? "Checking…" : "Sign in to check";
  const items = [
    {
      icon: Server,
      name: "Fuse program",
      status: `Deployed · ${CLUSTER}`,
      tone: "ok",
      body: "Anchor program that owns each vault's token account through a PDA. Per-payment, daily and lifetime limits, the recipient allowlist, validity window, pause, revoke and replay protection are enforced on-chain.",
      detail: PROGRAM_ID,
    },
    {
      icon: Database,
      name: "Fuse API and database",
      status: apiUp === null ? "Checking…" : apiUp ? "Connected" : "Unreachable",
      tone: apiUp ? "ok" : apiUp === false ? "bad" : "muted",
      body: "Fastify API on PostgreSQL (Supabase in deployment). Wallet sign-in, owner-signed admin transactions, payment lifecycle, incidents and the activity feed.",
    },
    {
      icon: Bot,
      name: "Claude security analysis",
      status: status ? (status.ai.configured ? `${status.ai.live ? "Live" : "Configured"} · ${status.ai.model ?? status.ai.provider}` : "Not configured") : unknown,
      tone: status?.ai.configured ? "ok" : "muted",
      body: "Reads the payment context and research content and returns a risk assessment. This is a backend control: it never overrides or replaces the on-chain policy.",
    },
    {
      icon: Globe,
      name: "Firecrawl research",
      status: status ? (status.research.firecrawl ? "Configured" : status.research.fixtures ? "Fixtures only" : "Not configured") : unknown,
      tone: status?.research.firecrawl ? "ok" : "muted",
      body: "Fetches the untrusted pages an agent reads so the security engine can check them for prompt injection before a payment is prepared.",
    },
    {
      icon: Zap,
      name: "x402 payments",
      status: "Via @fuse/sdk",
      tone: "muted",
      body: "Paid APIs answer 402 Payment Required with a price and pay-to address. The agent pays through Fuse with the SDK and retries with the payment proof.",
    },
  ];

  return (
    <>
      <PageHeader title="Integrations" body="What the console is connected to right now." />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {items.map(({ icon: Icon, name, status: s, tone, body, detail }) => (
          <Card key={name} className="p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="grid size-9 place-items-center rounded-xl border border-line bg-raised text-muted">
                  <Icon className="size-4" />
                </span>
                <p className="text-sm font-semibold">{name}</p>
              </div>
              <span
                className={
                  tone === "ok"
                    ? "rounded-full bg-ok-dim px-2.5 py-0.5 font-mono text-xs text-ok"
                    : tone === "bad"
                      ? "rounded-full bg-bad-dim px-2.5 py-0.5 font-mono text-xs text-bad"
                      : "rounded-full border border-line-strong px-2.5 py-0.5 font-mono text-xs text-muted"
                }
              >
                {s}
              </span>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-muted">{body}</p>
            {detail && (
              <div className="mt-3">
                <Address value={detail} label="Program ID" head={8} tail={8} />
              </div>
            )}
          </Card>
        ))}
      </div>
    </>
  );
}
