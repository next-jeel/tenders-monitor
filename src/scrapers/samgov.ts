import { parseDate } from "../dates.js";
import { safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, type ScraperContext } from "./base.js";

export interface SamGovOpportunity {
  _id?: string | null;
  solicitationNumber?: string | null;
  title?: string | null;
  type?: { value?: string | null } | null;
  publishDate?: string | null;
  responseDate?: string | null;
  organizationHierarchy?: Array<{ name?: string | null }> | null;
}

/**
 * Scraper for SAM.gov public search API filtered to active solicitations performed in Saudi Arabia
 * (US Embassy Riyadh, Consulates Jeddah/Dhahran, USACE/DoD facilities — zero overlap with Etimad).
 */
export class SamGovScraper extends BaseScraper {
  readonly siteName = "SAMGov";
  readonly baseUrl = "https://sam.gov";
  readonly allowedHosts = ["sam.gov", "www.sam.gov"] as const;
  readonly apiUrl =
    "https://sam.gov/api/prod/sgs/v1/search/?index=opp&page=0&sort=-modifiedDate&size=25&mode=search&is_active=true&pop_country=SAU";
  pageSize = 25;
  maxPages = 10;

  buildPageUrl(page: number): string {
    const parsed = new URL(this.apiUrl);
    parsed.searchParams.set("page", String(page));
    parsed.searchParams.set("size", String(this.pageSize));
    return parsed.toString();
  }

  parseOpportunity(item: SamGovOpportunity): Tender | null {
    const id = String(item._id ?? "").trim();
    const title = String(item.title ?? "").replace(/\s+/g, " ").trim();
    if (!id || !title) return null;

    const solicitationNumber = String(item.solicitationNumber ?? "").trim();
    const refNumber = solicitationNumber || id;
    const publishDateRaw = String(item.publishDate ?? "").trim();
    const closeDateRaw = String(item.responseDate ?? "").trim();

    const orgs = Array.isArray(item.organizationHierarchy)
      ? item.organizationHierarchy.map((o) => String(o?.name ?? "").trim()).filter(Boolean)
      : [];
    const agency = orgs[orgs.length - 1] ?? "";
    const oppType = String(item.type?.value ?? "").trim();
    const link = this.buildSourceUrl(`/opp/${encodeURIComponent(id)}/view`);

    return {
      site: this.siteName,
      title,
      refNumber,
      publishDate: publishDateRaw ? parseDate(publishDateRaw) : null,
      closeDate: closeDateRaw ? parseDate(closeDateRaw) : null,
      publishDateRaw,
      closeDateRaw,
      link,
      description: [oppType, agency, solicitationNumber].filter(Boolean).join(" | ").slice(0, 500),
      rawData: {
        agency,
        activity: oppType,
      },
    };
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    const tenders: Tender[] = [];
    const seen = new Set<string>();

    for (let page = 0; page < this.maxPages; page += 1) {
      if (ctx.signal?.aborted) {
        this.recordRunError(`SAMGov stopped at page ${page}`, ctx.signal.reason ?? new Error("Aborted"));
        break;
      }

      try {
        const response = await safeFetchText(this.buildPageUrl(page), {
          allowedHosts: this.allowedHosts,
          headers: { Accept: "application/hal+json, application/json, */*" },
          timeoutMs: 15_000,
          logger: log,
          fetchImpl: ctx.fetchImpl,
          sleepImpl: ctx.sleepImpl,
          signal: ctx.signal,
        });

        const parsed = JSON.parse(response.text) as {
          _embedded?: { results?: unknown };
          page?: { totalPages?: unknown; totalElements?: unknown; size?: unknown };
        };
        const results = parsed?._embedded?.results;
        if (!Array.isArray(results)) {
          this.recordRunError("SAMGov API payload missing _embedded.results array");
          break;
        }

        for (const raw of results) {
          if (!raw || typeof raw !== "object") continue;
          const opp = raw as SamGovOpportunity;
          const oppId = String(opp._id ?? "").trim();
          const tender = this.parseOpportunity(opp);
          if (!tender) continue;
          const dedupKey = oppId || tender.refNumber || tender.link;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          tenders.push(tender);
        }

        if (results.length === 0) break;
        const totalPages = Number(parsed?.page?.totalPages);
        if (Number.isFinite(totalPages) && totalPages >= 0) {
          if (page + 1 >= totalPages) break;
          continue;
        }
        const totalElements = Number(parsed?.page?.totalElements);
        if (Number.isFinite(totalElements) && totalElements >= 0) {
          if ((page + 1) * this.pageSize >= totalElements) break;
          continue;
        }
        if (results.length < this.pageSize) break;
      } catch (err) {
        log.error(`Failed to scrape SAMGov API (page ${page}): ${String(err)}`);
        this.recordRunError(`Failed to scrape SAMGov API (page ${page})`, err);
        break;
      }
    }

    log.info(`SAMGov total: ${tenders.length} active Saudi solicitations scraped`);
    return tenders;
  }
}
