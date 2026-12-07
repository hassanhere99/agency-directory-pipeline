import {
  CheerioCrawler,
  type CheerioCrawlingContext,
  LogLevel,
  log,
  MemoryStorageBackend,
  SessionError,
} from "@crawlee/cheerio";
import { type PoliteHttpClient, Refused } from "./polite-client.ts";
import {
  MIN_CANDIDATE_SCORE,
  MIN_FOLLOW_SCORE,
  type Score,
  scoreLink,
  scorePage,
} from "./score.ts";
import { isOnSite, urlKey } from "./url.ts";

export type Limits = { maxDepth: number; maxRequests: number };
export const DEFAULT_LIMITS: Limits = { maxDepth: 2, maxRequests: 15 };

const FOLLOW_PER_PAGE = 5;
const MAX_CHILD_SITEMAPS = 3;
const MAX_CANDIDATES = 10;
const FILE_LINK = /\.(pdf|docx?|xlsx?|pptx?|jpe?g|png|gif|svg|zip|mp4|ics)$/i;

export type Candidate = {
  url: string;
  score: number;
  reasons: string[];
  /** Set when the page is on another host. Such pages are recorded, never fetched. */
  externalHost: string | null;
};

export type SiteResult = {
  outcome: "found" | "nothing_found" | "blocked_by_robots" | "error";
  message: string | null;
  /** The home page after redirects. Null when it could not be read. */
  homeUrl: string | null;
  requests: number;
  /** Best first. */
  candidates: Candidate[];
};

type Seen = { url: URL; link: Score; page: Score; externalHost: string | null };
type PageData = { kind: "home" | "sitemap" | "page"; depth: number };

// Crawlee logs every skipped and failed request. We report them in the result instead.
if (!process.env.CRAWLEE_LOG_LEVEL) log.setLevel(LogLevel.OFF);

/** Looks for the staff directory of one site. The caller runs one site at a time. */
export async function discoverSite(
  http: PoliteHttpClient,
  websiteUrl: string,
  limits: Limits = DEFAULT_LIMITS,
): Promise<SiteResult> {
  const seen = new Map<string, Seen>();
  const queued = new Set<string>();
  const problems = new Map<string, number>();
  // An object, so the handlers below can set these.
  const home: { url: URL | null; error: Error | null } = { url: null, error: null };

  http.startSite(limits.maxRequests);

  const crawler = new CheerioCrawler({
    httpClient: http,
    // Nothing on disk and a new queue per site, so no run can skip what an earlier one saw.
    storageBackend: new MemoryStorageBackend(),
    maxConcurrency: 1,
    maxRequestRetries: 1,
    // Covers the waits between requests as well. Each request has its own shorter timeout.
    navigationTimeoutSecs: 180,
    requestHandler: async (context) => {
      const { kind } = context.request.userData as PageData;
      if (kind === "home") await readHome(context);
      else if (kind === "sitemap") await readSitemap(context);
      else await readPage(context);
    },
    // Crawlee raises SessionError for 401, 403 and 429. Asking again would be rude.
    errorHandler: ({ request }, error) => {
      if (error instanceof SessionError) request.noRetry = true;
    },
    failedRequestHandler: ({ request }, error) => {
      const { kind } = request.userData as PageData;
      if (kind === "home") {
        home.error = error;
        return;
      }
      if (kind === "sitemap") return;
      const entry = seen.get(urlKey(new URL(request.url)));
      if (error instanceof Refused && error.reason === "off_site") {
        const target = new URL(error.url);
        if (entry) {
          entry.url = target;
          entry.externalHost = target.hostname;
          entry.link.reasons.push(`redirected from ${request.url}`);
        }
        return;
      }
      const problem = error instanceof Refused ? error.message : "request failed";
      problems.set(problem, (problems.get(problem) ?? 0) + 1);
      if (error instanceof Refused && error.reason === "robots") {
        entry?.link.reasons.push("not fetched: robots.txt disallows it");
      }
    },
  });

  try {
    await crawler.run([{ url: websiteUrl, userData: { kind: "home", depth: 0 } }]);
  } finally {
    await crawler.destroy();
  }

  const read = { requests: http.requests, homeUrl: home.url?.href ?? null };
  if (!home.url) return { ...read, ...homeFailure(home.error), candidates: [] };

  const candidates = rank(seen);
  const notes = [...problems].map(([problem, count]) => `${count} x ${problem}`);
  return {
    ...read,
    outcome: candidates.length > 0 ? "found" : "nothing_found",
    message: notes.length > 0 ? `pages not read: ${notes.join("; ")}` : null,
    candidates,
  };

  async function readHome(context: CheerioCrawlingContext): Promise<void> {
    const url = new URL(context.request.loadedUrl ?? context.request.url);
    if (context.response.status >= 400) {
      home.error = new Error(`the home page returned HTTP ${context.response.status}`);
      return;
    }
    home.url = url;
    // After a redirect, the host we ended up on is the site.
    http.siteHost = url.hostname;
    queued.add(urlKey(url));
    await context.addRequests([
      { url: new URL("/sitemap.xml", url).href, userData: { kind: "sitemap", depth: 0 } },
    ]);
    await readLinks(context, url, 0);
  }

  async function readSitemap({ $, response, addRequests }: CheerioCrawlingContext) {
    const site = home.url?.hostname;
    if (response.status >= 400 || !site) return;
    const locations = (selector: string) =>
      $(selector)
        .toArray()
        .flatMap((element) => URL.parse($(element).text().trim()) ?? [])
        .filter((url) => isOnSite(url, site));

    const children = locations("sitemapindex > sitemap > loc").slice(0, MAX_CHILD_SITEMAPS);
    await addRequests(
      children.map((url) => ({ url: url.href, userData: { kind: "sitemap", depth: 0 } })),
    );
    const links = locations("urlset > url > loc").map((url) => ({ url, text: "" }));
    await follow(addRequests, consider(links, "listed in sitemap.xml"), 1);
  }

  async function readPage(context: CheerioCrawlingContext): Promise<void> {
    const { $, request, response } = context;
    const requestKey = urlKey(new URL(request.url));
    // A dead link is not a candidate.
    if (response.status >= 400) {
      seen.delete(requestKey);
      return;
    }
    const url = new URL(request.loadedUrl ?? request.url);
    const key = urlKey(url);
    let entry = seen.get(requestKey);
    if (entry && key !== requestKey) {
      // File it under where it really is, keeping the better of two link scores.
      seen.delete(requestKey);
      const other = seen.get(key);
      if (other && other.link.score >= entry.link.score) {
        entry = other;
      } else {
        entry.url = url;
        entry.link.reasons.push(`redirected from ${request.url}`);
      }
    }
    queued.add(key);
    // A redirect back to the home page says nothing about a directory.
    if (home.url && key === urlKey(home.url)) {
      seen.delete(key);
      return;
    }
    entry ??= { url, link: { score: 0, reasons: [] }, page: scorePage("", 0), externalHost: null };
    const emails = new Set(
      $('a[href^="mailto:" i]')
        .toArray()
        .map((a) => ($(a).attr("href") ?? "").split("?")[0]?.toLowerCase()),
    );
    entry.page = scorePage(`${$("title").text()} ${$("h1").text()}`, emails.size);
    seen.set(key, entry);

    await readLinks(context, url, (request.userData as PageData).depth);
  }

  async function readLinks(context: CheerioCrawlingContext, pageUrl: URL, depth: number) {
    const { $, addRequests } = context;
    const base = URL.parse($("base[href]").attr("href") ?? "", pageUrl.href) ?? pageUrl;
    const links = $("a[href]")
      .toArray()
      .flatMap((element) => {
        const a = $(element);
        const url = URL.parse((a.attr("href") ?? "").trim(), base.href);
        if (!url) return [];
        const text = a.text().trim() || a.attr("aria-label") || a.find("img").attr("alt") || "";
        return { url, text };
      });
    const found = consider(links, `linked from ${pageUrl.pathname}`);
    await follow(addRequests, found, depth + 1);
  }

  /** Scores links and remembers them. Returns the ones that may be fetched. */
  function consider(links: { url: URL; text: string }[], where: string) {
    const fetchable: { url: URL; score: number }[] = [];
    for (const { url, text } of links) {
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      url.hash = "";
      const key = urlKey(url);
      if (home.url && key === urlKey(home.url)) continue;
      const link = scoreLink(url, text);
      if (link.score < MIN_FOLLOW_SCORE) continue;
      link.reasons.push(where);

      const onSite = home.url !== null && isOnSite(url, home.url.hostname);
      const previous = seen.get(key);
      if (!previous) {
        const externalHost = onSite ? null : url.hostname;
        seen.set(key, { url, link, page: scorePage("", 0), externalHost });
      } else if (link.score > previous.link.score) {
        previous.link = link;
      }
      if (onSite && !FILE_LINK.test(url.pathname)) fetchable.push({ url, score: link.score });
    }
    return fetchable;
  }

  async function follow(
    addRequests: CheerioCrawlingContext["addRequests"],
    links: { url: URL; score: number }[],
    depth: number,
  ): Promise<void> {
    if (depth > limits.maxDepth) return;
    const next = [];
    for (const { url } of links.sort((a, b) => b.score - a.score)) {
      if (next.length === FOLLOW_PER_PAGE) break;
      if (queued.has(urlKey(url))) continue;
      queued.add(urlKey(url));
      next.push({ url: url.href, userData: { kind: "page", depth } });
    }
    await addRequests(next);
  }
}

function homeFailure(error: Error | null): Pick<SiteResult, "outcome" | "message"> {
  if (error instanceof Refused && error.reason === "robots") {
    return { outcome: "blocked_by_robots", message: `${error.message}: ${error.url}` };
  }
  // Some connection errors have a code and an empty message.
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return { outcome: "error", message: error?.message || code || "the home page was not read" };
}

function rank(seen: Map<string, Seen>): Candidate[] {
  return [...seen.values()]
    .map(({ url, link, page, externalHost }) => ({
      url: url.href,
      score: link.score + page.score,
      reasons: [
        ...link.reasons,
        ...page.reasons,
        ...(externalHost ? [`on another host (${externalHost}), not fetched`] : []),
      ],
      externalHost,
    }))
    .filter((candidate) => candidate.score >= MIN_CANDIDATE_SCORE)
    .sort((a, b) => b.score - a.score || a.url.length - b.url.length || a.url.localeCompare(b.url))
    .slice(0, MAX_CANDIDATES);
}
