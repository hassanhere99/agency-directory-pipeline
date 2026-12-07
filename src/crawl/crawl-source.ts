import { HttpCrawler, LogLevel, log, MemoryStorageBackend, SessionError } from "@crawlee/cheerio";
import { load } from "cheerio";
import { type PoliteHttpClient, Refused } from "../discovery/polite-client.ts";
import { urlKey } from "../discovery/url.ts";
import { BrowserNotStarted, type Fetched, type Renderer } from "./browser.ts";
import { needsBrowser } from "./content.ts";
import { paginationLinks } from "./pagination.ts";

// Crawlee logs every skipped and failed request. We report them in the result instead.
if (!process.env.CRAWLEE_LOG_LEVEL) log.setLevel(LogLevel.OFF);

export type FetchMode = "static" | "browser";

export type Source = {
  url: string;
  /** Null: decide from the first page with needsBrowser(). */
  mode: FetchMode | null;
  maxPages: number;
  maxRequests: number;
};

export type Page = {
  url: string;
  finalUrl: string;
  status: number;
  fetchedWith: FetchMode;
  body: Buffer;
  /** The document after scripts ran, when the browser was used. */
  rendered: string | null;
  /** What change detection looks at: the rendered document, else the body if it is HTML. */
  html: string | null;
  nextUrls: string[];
  /** Requests the browser was refused while rendering this page. */
  problems: string[];
};

/** A page already saved in this run. It is not fetched again. */
export type SavedPage = {
  url: string;
  finalUrl: string;
  nextUrls: string[];
  fetchedWith: FetchMode;
  problems: string[];
};

export type CrawlResult = { truncated: boolean; notes: string | null };

/** Trying again now would give the same answer. */
export class PermanentFailure extends Error {}

/**
 * Fetches one district's directory page and its pagination pages. Each page is handed to
 * save() as soon as it arrives. Throws PermanentFailure, or any other error when the whole
 * district should be tried again later.
 */
export async function crawlSource(
  tools: { http: PoliteHttpClient; renderer: Renderer; signal: AbortSignal },
  source: Source,
  saved: SavedPage[],
  save: (page: Page) => Promise<void>,
): Promise<CrawlResult> {
  const { http, renderer, signal } = tools;
  const start = new URL(source.url);
  const savedByKey = new Map(saved.map((page) => [key(page.url), page]));
  const planned = new Set<string>();
  const problems = new Map<string, number>();
  const note = (problem: string) => problems.set(problem, (problems.get(problem) ?? 0) + 1);
  let mode = source.mode ?? savedByKey.get(key(source.url))?.fetchedWith ?? null;
  let truncated = false;
  // Why the whole attempt must be repeated, and why the first page cannot be had at all.
  let retry: Error | null = null;
  let fatal: string | null = null;

  http.startSite(source.maxRequests);
  http.siteHost = start.hostname;
  renderer.scripts.clear();

  /** Counts pages against the cap and returns those that still have to be fetched. */
  function plan(urls: string[]): string[] {
    const waiting = [...urls];
    const toFetch: string[] = [];
    // The list grows while we walk it: a saved page adds the links it had.
    for (const url of waiting) {
      if (planned.has(key(url))) continue;
      if (planned.size >= source.maxPages) {
        truncated = true;
        break;
      }
      planned.add(key(url));
      const done = savedByKey.get(key(url));
      if (done) {
        planned.add(key(done.finalUrl));
        // What was missing when it was saved is still missing from this run.
        for (const problem of done.problems) note(problem);
        waiting.push(...done.nextUrls);
      } else {
        toFetch.push(url);
      }
    }
    return toFetch;
  }

  const raw = new Map<string, Buffer>();
  const statuses = new Map<string, number>();

  const crawler = new HttpCrawler({
    httpClient: http,
    storageBackend: new MemoryStorageBackend(),
    maxConcurrency: 1,
    maxRequestRetries: 1,
    // Both cover the waits between requests. Each request has its own shorter timeout.
    navigationTimeoutSecs: 180,
    requestHandlerTimeoutSecs: 900,
    // A confirmed directory may be a PDF or another file. It is saved too.
    additionalMimeTypes: ["*/*"],
    preNavigationHooks: [() => signal.throwIfAborted()],
    postNavigationHooks: [
      // Runs before Crawlee decodes the body, so these are the bytes the server sent.
      async ({ request, response }) => {
        statuses.set(request.url, response.status);
        raw.set(request.url, Buffer.from(await response.clone().arrayBuffer()));
      },
    ],
    requestHandler: async ({ request, response, contentType, addRequests }) => {
      const body = raw.get(request.url) ?? Buffer.alloc(0);
      const finalUrl = new URL(request.loadedUrl ?? request.url);
      const ok = response.status >= 200 && response.status < 300;
      const isHtml = /html/.test(contentType.type);
      let html = isHtml ? await decode(body, response.headers.get("content-type")) : null;
      let rendered: string | null = null;
      let refused: string[] = [];

      if (ok && html !== null) {
        mode ??= needsBrowser(html) ? "browser" : "static";
        if (mode === "browser") {
          const document: Fetched = {
            url: finalUrl.href,
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body,
          };
          const result = await renderer.render(http, document, signal);
          refused = result.problems;
          for (const problem of refused) note(problem);
          rendered = html = result.html;
        }
      }

      const nextUrls = ok && html !== null ? paginationLinks(load(html), finalUrl) : [];
      await save({
        url: request.url,
        finalUrl: finalUrl.href,
        status: response.status,
        fetchedWith: rendered === null ? "static" : "browser",
        body,
        rendered,
        html,
        nextUrls,
        problems: refused,
      });
      planned.add(key(finalUrl.href));

      if (!ok) {
        const problem = `HTTP ${response.status}`;
        if (key(request.url) === key(source.url)) fatal = `the directory page returned ${problem}`;
        else note(`${problem} for a pagination page`);
      }
      await addRequests(plan(nextUrls));
    },
    // Crawlee raises SessionError for 401, 403 and 429. Asking again would be rude.
    errorHandler: ({ request }, error) => {
      if (error instanceof SessionError) request.noRetry = true;
    },
    failedRequestHandler: ({ request }, error) => {
      const status = statuses.get(request.url);
      const forbidden = status === 401 || status === 403;
      let problem: string;
      if (error instanceof BrowserNotStarted) {
        // Fails the district whichever page it was, rather than leaving it half rendered.
        fatal = error.message;
        return;
      }
      if (error instanceof Refused && error.reason === "limit" && status !== 429) {
        truncated = true;
        problem = error.message;
      } else if (error instanceof Refused && error.reason === "off_site") {
        problem = `redirects to another host: ${error.url}`;
      } else if (error instanceof Refused || forbidden) {
        problem = forbidden ? `HTTP ${status}` : error.message;
      } else {
        const cause = status && status >= 400 ? `HTTP ${status}` : error.message;
        retry = new Error(`${request.url}: ${cause}`);
        return;
      }
      if (key(request.url) === key(source.url)) fatal = problem;
      else note(problem);
    },
  });

  try {
    await crawler.run(plan([source.url]));
  } finally {
    await crawler.destroy();
  }
  // Ctrl+C also makes Crawlee stop early. A partial crawl must not count as done.
  signal.throwIfAborted();
  if (retry) throw retry;
  if (fatal) throw new PermanentFailure(fatal);
  const notes = [...problems].map(([problem, count]) => `${count} x ${problem}`).join("; ");
  return { truncated, notes: notes || null };
}

function key(url: string): string {
  return urlKey(new URL(url));
}

/** The charset from the header, else from a <meta> tag, else UTF-8. */
async function decode(body: Buffer, contentType: string | null): Promise<string> {
  const declared =
    /charset=["']?([\w-]+)/i.exec(contentType ?? "")?.[1] ??
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString("latin1"))?.[1];
  try {
    return new TextDecoder(declared ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}
