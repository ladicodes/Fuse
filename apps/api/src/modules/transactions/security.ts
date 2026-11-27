/**
 * Security-analysis seam for Part 4 (spec §3.2 step 6). Part 3 ships ONLY this interface and a
 * pass-through implementation that analyzes nothing; no AI analysis exists yet and none is
 * claimed. Whatever an analyzer decides, it can only make the backend REFUSE to help — it can never
 * approve a payment the deterministic prechecks or the on-chain program reject.
 */
export interface PaymentContext {
  organizationId: string;
  agentId: string;
  vaultId: string;
  recipient: string;
  mint: string;
  amount: bigint;
  purpose: string;
  metadata: Record<string, unknown>;
}

export interface SecurityVerdict {
  engine: string;
  /** "allow" never overrides a deterministic or on-chain rejection. */
  decision: "allow" | "block";
  reasonCode: string | null;
  detail: Record<string, unknown>;
}

export interface SecurityAnalyzer {
  analyze(context: PaymentContext): Promise<SecurityVerdict>;
}

export class PassThroughSecurityAnalyzer implements SecurityAnalyzer {
  public async analyze(): Promise<SecurityVerdict> {
    return {
      engine: "none",
      decision: "allow",
      reasonCode: null,
      detail: { note: "No security analysis is implemented in Part 3; deterministic and on-chain controls apply." },
    };
  }
}
