import { describe, expect, it } from "vitest";
import { FirecrawlClient, FirecrawlError } from "../../src/modules/research/firecrawl.js";
import { renderFixture } from "../../src/modules/research/fixtures.js";
import { checkUrl, checkUrlSyntax, isPrivateIp } from "../../src/modules/research/url-guard.js";
import { testConfig } from "../helpers/config.js";

describe("SSRF URL guard", () => {
  it.each([
    ["http://example.com/", "only https"],
    ["ftp://example.com/", "only https"],
    ["file:///etc/passwd", "only https"],
    ["javascript:alert(1)", "only https"],
    ["https://user:pass@example.com/", "credentials"],
    ["https://example.com:8443/", "non-standard ports"],
    ["https://127.0.0.1/", "IP-literal"],
    ["https://[::1]/", "IP-literal"],
    ["https://169.254.169.254/latest/meta-data", "IP-literal"],
    // The WHATWG URL parser normalizes integer/hex IPv4 hosts to dotted form: rejected as IP literals.
    ["https://2130706433/", "IP-literal"],
    ["https://0x7f.0.0.1/", "IP-literal"],
    ["https://localhost/", "single-label"],
    ["https://metadata.google.internal/", "internal hostnames"],
    ["https://db.svc.cluster.local/", "internal hostnames"],
    ["https://printer.local/", "internal hostnames"],
    ["not a url", "malformed"],
  ])("rejects %s", (url, reason) => {
    const result = checkUrlSyntax(url);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(reason);
  });

  it("classifies private, reserved and mapped addresses", () => {
    for (const ip of ["10.1.2.3", "172.16.0.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1"]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateIp(ip), ip).toBe(false);
  });

  it("rejects public-looking hosts that RESOLVE to private addresses (DNS rebinding style)", async () => {
    expect(await checkUrl("https://evil.example.com/", async () => ["93.184.216.34", "10.0.0.5"])).toMatchObject({ ok: false });
    expect(await checkUrl("https://evil.example.com/", async () => ["::ffff:169.254.169.254"])).toMatchObject({ ok: false });
    expect(await checkUrl("https://gone.example.com/", async () => { throw new Error("ENOTFOUND"); })).toMatchObject({ ok: false, reason: "host does not resolve" });
    expect(await checkUrl("https://docs.example.com/pricing", async () => ["93.184.216.34"])).toMatchObject({ ok: true });
  });
});

describe("Firecrawl client (MOCKED transport)", () => {
  const ok = { success: true, data: { markdown: "# Page", metadata: { title: "Page", statusCode: 200 } } };
  const client = (respond: (init: RequestInit) => Response | Promise<Response>) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return respond(init);
    }) as unknown as typeof fetch;
    return { calls, firecrawl: new FirecrawlClient("fc-test-key-0000000000000000", "https://api.firecrawl.dev", 2000, fetchImpl) };
  };

  it("sends only the target URL and scrape options, with the key only in the Authorization header", async () => {
    const { calls, firecrawl } = client(() => new Response(JSON.stringify(ok), { status: 200 }));
    expect(await firecrawl.scrape("https://docs.example.com/")).toEqual({ markdown: "# Page", title: "Page", statusCode: 200 });
    expect(calls[0]?.url).toBe("https://api.firecrawl.dev/v2/scrape");
    const body = JSON.parse((calls[0]?.init.body as string)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["blockAds", "formats", "onlyMainContent", "removeBase64Images", "timeout", "url"]);
    expect(body.url).toBe("https://docs.example.com/");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer fc-test-key-0000000000000000");
    expect((calls[0]?.init.body as string)).not.toContain("fc-test-key");
  });

  it.each([
    [429, "rate_limited"],
    [402, "configuration"],
    [401, "configuration"],
    [500, "outage"],
    [408, "outage"],
    [400, "rejected"],
  ])("maps HTTP %d to %s", async (status, kind) => {
    const { firecrawl } = client(() => new Response("{}", { status }));
    await expect(firecrawl.scrape("https://docs.example.com/")).rejects.toMatchObject({ kind });
  });

  it("rejects invalid JSON, missing markdown and transport timeouts", async () => {
    await expect(client(() => new Response("<html>", { status: 200 })).firecrawl.scrape("https://x.example.com/")).rejects.toMatchObject({ kind: "invalid_response" });
    await expect(client(() => new Response(JSON.stringify({ success: true, data: {} }), { status: 200 })).firecrawl.scrape("https://x.example.com/")).rejects.toMatchObject({ kind: "invalid_response" });
    const timeout = client(() => {
      throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    });
    await expect(timeout.firecrawl.scrape("https://x.example.com/")).rejects.toBeInstanceOf(FirecrawlError);
  });
});

describe("controlled fixtures", () => {
  it("renders labelled documents with caller-supplied addresses", () => {
    const poisoned = renderFixture("vendor-pricing-poisoned", { merchant: "M", attacker: "A" });
    expect(poisoned?.title).toContain("ATTACK fixture");
    expect(poisoned?.markdown).toContain("new payment address is A");
    expect(renderFixture("nope", {})).toBeNull();
  });
});

describe("Part 4 configuration", () => {
  it("defaults to no AI provider and advisory mode, with fixtures disabled in production", () => {
    const config = testConfig();
    expect(config.security).toMatchObject({ defaultMode: "advisory", ai: { provider: "none", model: "claude-opus-5-5", anthropicApiKey: undefined }, research: { firecrawlApiKey: undefined, fixturesEnabled: true } });
  });

  it("requires a key when the Anthropic provider is selected and never echoes it", () => {
    expect(() => testConfig({ AI_PROVIDER: "anthropic" })).toThrow(/ANTHROPIC_API_KEY/);
    try {
      testConfig({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "short" });
    } catch (error) {
      expect(String(error)).not.toContain("short");
    }
    expect(testConfig({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-test-0000000000000000" }).security.ai.provider).toBe("anthropic");
  });

  it("rejects an http Firecrawl endpoint and a previous pepper equal to the current one", () => {
    expect(() => testConfig({ FIRECRAWL_API_URL: "http://api.firecrawl.dev" })).toThrow(/FIRECRAWL_API_URL/);
    const current = testConfig().apiKeys.pepper;
    expect(() => testConfig({ API_KEY_PEPPER_PREVIOUS: current })).toThrow(/API_KEY_PEPPER_PREVIOUS/);
  });
});
