import { and, eq } from "drizzle-orm";
import type { AppConfig } from "../../config/env.js";
import type { Database } from "../../db/client.js";
import { type ResearchDocument, researchDocuments } from "../../db/schema.js";
import type { Clock } from "../../shared/clock.js";
import { sha256Hex } from "../../shared/crypto.js";
import { AppError, notFound } from "../../shared/errors.js";
import { scrubUntrusted } from "../../shared/redact.js";
import { recordAudit } from "../audit/service.js";
import type { AgentPrincipal } from "../auth/principal.js";
import { FirecrawlClient, FirecrawlError } from "./firecrawl.js";
import { renderFixture } from "./fixtures.js";
import { checkUrl, type Resolver, systemResolver } from "./url-guard.js";

export interface ResearchInput {
  url: string;
  /** Fixture substitutions (fixture:// only). */
  fixtureParams?: { merchant?: string | undefined; attacker?: string | undefined } | undefined;
}

/**
 * External-content retrieval for agents (spec §4.3). Provenance is recorded BY THE SERVER:
 * live Firecrawl fetches are "firecrawl"; controlled demo documents are "fixture". The payment
 * security engine can then analyse exactly what the agent read, by research id.
 */
export class ResearchService {
  private readonly firecrawl: FirecrawlClient | null;

  public constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly clock: Clock,
    options: { fetchImpl?: typeof fetch; resolver?: Resolver } = {},
  ) {
    const research = config.security.research;
    this.firecrawl = research.firecrawlApiKey === undefined ? null : new FirecrawlClient(research.firecrawlApiKey, research.firecrawlApiUrl, research.timeoutMs, options.fetchImpl);
    this.resolver = options.resolver ?? systemResolver;
  }

  private readonly resolver: Resolver;

  public status() {
    return {
      firecrawl: this.firecrawl === null ? "not_configured" : "configured",
      fixtures: this.config.security.research.fixturesEnabled ? "enabled" : "disabled",
      maxContentChars: this.config.security.research.maxContentChars,
    } as const;
  }

  public async fetch(principal: AgentPrincipal, input: ResearchInput, requestId: string): Promise<ResearchDocument> {
    const max = this.config.security.research.maxContentChars;
    let provenance: "firecrawl" | "fixture";
    let title: string | null;
    let raw: string;
    let statusCode: number | null = null;
    let url = input.url;

    if (input.url.startsWith("fixture://")) {
      if (!this.config.security.research.fixturesEnabled) throw new AppError("RESEARCH_URL_REJECTED", "Demonstration fixtures are disabled on this server");
      const fixture = renderFixture(input.url.slice("fixture://".length), input.fixtureParams ?? {});
      if (fixture === null) throw new AppError("RESEARCH_URL_REJECTED", "Unknown fixture");
      provenance = "fixture";
      title = fixture.title;
      raw = fixture.markdown;
    } else {
      if (input.fixtureParams !== undefined) throw new AppError("VALIDATION_ERROR", "fixtureParams apply to fixture:// URLs only", [{ path: "body.fixtureParams", message: "not allowed for live URLs" }]);
      const check = await checkUrl(input.url, this.resolver);
      if (!check.ok) throw new AppError("RESEARCH_URL_REJECTED", `URL rejected: ${check.reason}`);
      if (this.firecrawl === null) throw new AppError("RESEARCH_NOT_CONFIGURED", "Live research requires FIRECRAWL_API_KEY on the server");
      try {
        const result = await this.firecrawl.scrape(check.url.toString());
        url = check.url.toString();
        provenance = "firecrawl";
        title = result.title;
        raw = result.markdown;
        statusCode = result.statusCode;
      } catch (error) {
        if (error instanceof FirecrawlError) throw new AppError("RESEARCH_UNAVAILABLE", `Research provider failed: ${error.kind}`);
        throw error;
      }
    }
    // Scrub anything key-shaped before storing; bound the stored size.
    const scrubbed = scrubUntrusted(raw);
    const content = scrubbed.slice(0, max);
    const now = this.clock.now();
    const [doc] = await this.db
      .insert(researchDocuments)
      .values({ organizationId: principal.organizationId, agentId: principal.agentId, url: url.slice(0, 2048), provenance, title, content, contentSha256: sha256Hex(content), truncated: content.length < scrubbed.length, sourceStatusCode: statusCode, fetchedAt: now })
      .returning();
    if (doc === undefined) throw new Error("research insert returned no row");
    await recordAudit(this.db, {
      organizationId: principal.organizationId,
      actor: { type: "agent", id: principal.agentId },
      action: "research.fetched",
      outcome: "success",
      resourceType: "research_document",
      resourceId: doc.id,
      requestId,
      metadata: { provenance, contentSha256: doc.contentSha256, chars: content.length, truncated: doc.truncated, host: provenance === "fixture" ? "fixture" : new URL(url).hostname },
    });
    return doc;
  }

  public async get(principal: AgentPrincipal, id: string): Promise<ResearchDocument> {
    const [doc] = await this.db.select().from(researchDocuments).where(and(eq(researchDocuments.id, id), eq(researchDocuments.agentId, principal.agentId), eq(researchDocuments.organizationId, principal.organizationId)));
    if (doc === undefined) throw notFound("Research document");
    return doc;
  }
}

export function researchView(doc: ResearchDocument) {
  return {
    id: doc.id,
    url: doc.url,
    provenance: doc.provenance,
    simulated: doc.provenance === "fixture",
    title: doc.title,
    content: doc.content,
    contentSha256: doc.contentSha256,
    truncated: doc.truncated,
    sourceStatusCode: doc.sourceStatusCode,
    fetchedAt: doc.fetchedAt.toISOString(),
  };
}
