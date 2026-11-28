import { useState } from "react";
import { Database, Globe, Plus, RotateCcw, Server, Zap } from "lucide-react";
import { PageHeader } from "../layouts/ConsoleLayout";
import { Address, Button, Card, CardHeader, Field, Input } from "../components/ui";
import { PROGRAMS } from "../lib/addresses";
import { useStore } from "../state/store";

const ITEMS = [
  {
    icon: Server,
    name: "Fuse program",
    status: "Simulated",
    body: "Anchor program that owns the vault token account through a PDA. Policy, spend window, and revoked flag live in the vault account.",
    detail: PROGRAMS.fuse,
  },
  {
    icon: Zap,
    name: "x402 payments",
    status: "Simulated",
    body: "Paid APIs answer 402 Payment Required with a price and pay-to address. The agent pays through fuse::pay and retries with the payment proof.",
  },
  {
    icon: Globe,
    name: "Firecrawl",
    status: "Simulated",
    body: "Scrapes the untrusted pages the agent reads. The attack simulator uses a recorded page with hidden instructions.",
  },
  {
    icon: Database,
    name: "Supabase",
    status: "Simulated",
    body: "Stores decoded program events for alerting and the audit trail. Events currently stay in this browser.",
  },
];

export function Integrations() {
  const { state, dispatch } = useStore();
  const [deposit, setDeposit] = useState("1000");
  return (
    <>
      <PageHeader
        title="Integrations"
        body="This console runs a browser-side mirror of the program's checks. Each integration below is stubbed with recorded data until it is connected."
      />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {ITEMS.map(({ icon: Icon, name, status, body, detail }) => (
          <Card key={name} className="p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="grid size-9 place-items-center rounded-xl border border-line bg-raised text-muted">
                  <Icon className="size-4" />
                </span>
                <p className="text-sm font-semibold">{name}</p>
              </div>
              <span className="rounded-full border border-fuse/40 px-2.5 py-0.5 font-mono text-xs text-fuse-ink">{status}</span>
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

      <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card>
          <CardHeader title="Fund the vault" meta="Anyone can deposit. Only policy-checked instructions can withdraw." />
          <form
            className="flex items-end gap-3 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              const n = Number(deposit);
              if (n > 0) dispatch({ type: "deposit", amount: n });
            }}
          >
            <div className="flex-1">
              <Field label="Amount (USDC)">
                <Input type="number" min="0" step="1" value={deposit} onChange={(e) => setDeposit(e.target.value)} />
              </Field>
            </div>
            <Button type="submit">
              <Plus className="size-4" /> Deposit
            </Button>
          </form>
        </Card>
        <Card>
          <CardHeader title="Demo data" meta={`${state.ledger.length} ledger entries · ${state.events.length} events stored locally`} />
          <div className="flex flex-wrap gap-2 p-4">
            <Button onClick={() => dispatch({ type: "resetActivity" })}>
              <RotateCcw className="size-4" /> Clear activity
            </Button>
            <Button variant="ghost" onClick={() => dispatch({ type: "resetAll" })}>
              Reset everything
            </Button>
          </div>
        </Card>
      </div>
    </>
  );
}
