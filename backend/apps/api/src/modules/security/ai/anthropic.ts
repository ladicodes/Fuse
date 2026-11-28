import Anthropic from "@anthropic-ai/sdk";
import { AI_OUTPUT_JSON_SCHEMA } from "./schema.js";
import { type AiProvider, AiProviderError, type ProviderResponse } from "./analyzer.js";

/**
 * Claude provider (Anthropic Messages API, official SDK). Constrained JSON output via
 * `output_config.format`; the result is validated again locally by the strict schema.
 * No tools are passed: the model cannot take actions. The API key comes from configuration
 * (ANTHROPIC_API_KEY) and is never logged or sent anywhere else.
 */
export class AnthropicProvider implements AiProvider {
  public readonly name = "anthropic";
  public readonly live = true;
  private readonly client: Anthropic;

  public constructor(
    apiKey: string,
    public readonly model: string,
    private readonly effort: "low" | "medium" | "high",
    timeoutMs: number,
  ) {
    // One SDK retry for transient errors; the analyzer enforces the overall deadline.
    this.client = new Anthropic({ apiKey, maxRetries: 1, timeout: timeoutMs });
  }

  public async complete(prompt: { system: string; user: string }, signal: AbortSignal): Promise<ProviderResponse> {
    try {
      const message = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: 4096,
          system: prompt.system,
          messages: [{ role: "user", content: prompt.user }],
          output_config: { effort: this.effort, format: { type: "json_schema", schema: AI_OUTPUT_JSON_SCHEMA } },
        },
        { signal },
      );
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      return { text, model: message.model, stopReason: message.stop_reason };
    } catch (error) {
      throw classify(error);
    }
  }
}

function classify(error: unknown): AiProviderError {
  if (error instanceof Anthropic.APIConnectionTimeoutError) return new AiProviderError("timeout", "provider timed out");
  if (error instanceof Anthropic.APIUserAbortError) return new AiProviderError("timeout", "request aborted at deadline");
  if (error instanceof Anthropic.RateLimitError) return new AiProviderError("rate_limited", "provider rate limit");
  if (error instanceof Anthropic.APIConnectionError) return new AiProviderError("outage", "provider unreachable");
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) return new AiProviderError("configuration", "provider rejected credentials");
  if (error instanceof Anthropic.APIError) {
    const status: number = typeof error.status === "number" ? error.status : 0;
    if (status >= 500 || status === 529) return new AiProviderError("outage", `provider error ${String(status)}`);
    return new AiProviderError("bad_request", `provider rejected request ${String(status)}`);
  }
  return new AiProviderError("unknown", "provider call failed");
}
