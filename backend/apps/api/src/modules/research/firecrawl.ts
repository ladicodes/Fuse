/**
 * Minimal Firecrawl v2 scrape client (POST {base}/v2/scrape). Sends ONLY the target URL and
 * scrape options — never Fuse credentials, payment data or agent context. The API key is sent
 * solely in the Authorization header to the configured https Firecrawl endpoint.
 */
export interface ScrapeResult {
  markdown: string;
  title: string | null;
  statusCode: number | null;
}

export class FirecrawlError extends Error {
  public constructor(
    public readonly kind: "timeout" | "rate_limited" | "outage" | "rejected" | "invalid_response" | "configuration",
    message: string,
  ) {
    super(message);
    this.name = "FirecrawlError";
  }
}

const MAX_RESPONSE_BYTES = 2_000_000;

export class FirecrawlClient {
  public constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  public async scrape(url: string): Promise<ScrapeResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v2/scrape`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ url, formats: ["markdown"], onlyMainContent: false, timeout: Math.max(1000, this.timeoutMs - 1000), blockAds: true, removeBase64Images: true }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw new FirecrawlError("timeout", "Firecrawl timed out");
      throw new FirecrawlError("outage", "Firecrawl unreachable");
    }
    if (response.status === 429) throw new FirecrawlError("rate_limited", "Firecrawl rate limit");
    if (response.status === 401 || response.status === 402 || response.status === 403) throw new FirecrawlError("configuration", `Firecrawl rejected the API key or plan (${String(response.status)})`);
    if (response.status >= 500 || response.status === 408) throw new FirecrawlError("outage", `Firecrawl error ${String(response.status)}`);
    if (!response.ok) throw new FirecrawlError("rejected", `Firecrawl could not scrape the URL (${String(response.status)})`);
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new FirecrawlError("invalid_response", "Firecrawl response too large");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new FirecrawlError("invalid_response", "Firecrawl returned invalid JSON");
    }
    const data = (body as { success?: unknown; data?: { markdown?: unknown; metadata?: { title?: unknown; statusCode?: unknown } } }).data;
    if ((body as { success?: unknown }).success !== true || typeof data?.markdown !== "string") throw new FirecrawlError("invalid_response", "Firecrawl response missing markdown");
    return {
      markdown: data.markdown,
      title: typeof data.metadata?.title === "string" ? data.metadata.title.slice(0, 300) : null,
      statusCode: typeof data.metadata?.statusCode === "number" ? data.metadata.statusCode : null,
    };
  }
}
