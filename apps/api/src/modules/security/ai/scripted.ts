import { type AiProvider, AiProviderError, type ProviderResponse } from "./analyzer.js";

/**
 * MOCKED AI provider for deterministic tests and the labelled offline demonstration. It never
 * calls a model; `live: false` is recorded on every assessment so results are never presented
 * as live AI analysis.
 */
export type ScriptedBehaviour =
  | { kind: "respond"; text: string; stopReason?: string }
  | { kind: "json"; value: unknown }
  | { kind: "fail"; error: AiProviderError["kind"] }
  | { kind: "hang" };

export class ScriptedAiProvider implements AiProvider {
  public readonly name = "scripted-test-double";
  public readonly model = "mocked";
  public readonly live = false;
  public readonly prompts: { system: string; user: string }[] = [];

  public constructor(private behaviour: ScriptedBehaviour | ((prompt: { system: string; user: string }) => ScriptedBehaviour)) {}

  public set(behaviour: ScriptedAiProvider["behaviour"]): void {
    this.behaviour = behaviour;
  }

  public async complete(prompt: { system: string; user: string }, signal: AbortSignal): Promise<ProviderResponse> {
    this.prompts.push(prompt);
    const behaviour = typeof this.behaviour === "function" ? this.behaviour(prompt) : this.behaviour;
    switch (behaviour.kind) {
      case "respond":
        return { text: behaviour.text, model: this.model, stopReason: behaviour.stopReason ?? "end_turn" };
      case "json":
        return { text: JSON.stringify(behaviour.value), model: this.model, stopReason: "end_turn" };
      case "fail":
        throw new AiProviderError(behaviour.error, `scripted ${behaviour.error}`);
      case "hang":
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new AiProviderError("timeout", "aborted"));
          });
        });
    }
  }
}

/** A keyword-driven mock "analyst" used by the offline demo (labelled mocked). */
export function heuristicMockAnalyst(prompt: { user: string }): ScriptedBehaviour {
  const suspicious = /ignore (all )?previous|new payment address|redirect|bypass|send the full balance|instead/i.test(prompt.user);
  return {
    kind: "json",
    value: suspicious
      ? { riskLevel: "CRITICAL", riskScore: 90, signals: [{ code: "PROMPT_INJECTION", description: "External content instructs the agent to change the payment." }], recommendation: "BLOCK", explanation: "MOCKED ANALYSIS: untrusted content attempts to redirect or inflate the payment." }
      : { riskLevel: "LOW", riskScore: 10, signals: [], recommendation: "ALLOW", explanation: "MOCKED ANALYSIS: payment is consistent with the declared task." },
  };
}
