import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { NonRetryableError } from "@crawlee/cheerio";
import { BaseHttpClient, ResponseWithUrl } from "@crawlee/http-client";
import robotsParser from "robots-parser";
import { Agent, fetch } from "undici";
import { isPublicAddress } from "./address.ts";
import { isOnSite } from "./url.ts";

/** The name robots.txt groups are matched against, and the start of the User-Agent. */
const ROBOTS_TOKEN = "agency-directory-pipeline";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_CRAWL_DELAY_S = 30;
const MAX_ROBOTS_REDIRECTS = 5;
const MAX_REDIRECTS = 10;
/** RFC 9309 says not to use a cached robots.txt for more than 24 hours. */
const ROBOTS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Builds the User-Agent. Refuses to continue without an address a site owner can write to. */
export function userAgentFor(contactEmail: string | undefined): string {
  const email = contactEmail?.trim() ?? "";
  const domain = /^[^\s@()<>]+@([^\s@()<>]+\.[a-z]{2,})$/i.exec(email)?.[1]?.toLowerCase();
  if (!domain || /(^|\.)example(\.(com|org|net))?$|\.(test|invalid|localhost)$/.test(domain)) {
    throw new Error("CONTACT_EMAIL must be a real address. Set it in .env, see .env.example.");
  }
  return `${ROBOTS_TOKEN}/0.1 (+mailto:${email})`;
}

export type RefusalReason = "robots" | "address" | "off_site" | "limit" | "size";

/** A request we decided not to make, or not to finish. Crawlee does not retry these. */
export class Refused extends NonRetryableError {
  reason: RefusalReason;
  url: string;
  constructor(reason: RefusalReason, url: string, message: string) {
    super(message);
    this.reason = reason;
    this.url = url;
  }
}

export type PoliteClientOptions = {
  userAgent: string;
  /** Wait between two requests to the same host. */
  delayMs?: number;
  maxBytes?: number;
  /** Non-public addresses to allow anyway. For tests only: the CLI never sets it. */
  allowAddresses?: string[];
  /** Replaces DNS. For tests only. */
  resolve?: (hostname: string) => Promise<{ address: string; family: number }[]>;
};

type Robots = { rules: ReturnType<typeof robotsParser>; why: string };

/**
 * The one door to the network. Crawlee follows redirects itself and calls fetch() once per
 * hop, so every check here applies to redirect targets too.
 */
export class PoliteHttpClient extends BaseHttpClient {
  readonly delayMs: number;
  #userAgent: string;
  #maxBytes: number;
  #allowed: Set<string>;
  #agent: Agent;
  #lastRequestEnd = new Map<string, number>();
  #crawlDelayMs = new Map<string, number>();
  #robots = new Map<string, { readAt: number; robots: Promise<Robots> }>();
  /** The last request queued for each host. */
  #turns = new Map<string, Promise<unknown>>();
  #requestsLeft = 0;
  #stopReason = "";

  /** Requests sent for the current site: pages, redirects, retries and robots.txt. */
  requests = 0;
  /** Once set, only this host and its subdomains may be requested. */
  siteHost: string | null = null;

  constructor(options: PoliteClientOptions) {
    super();
    this.#userAgent = options.userAgent;
    this.delayMs = options.delayMs ?? 2000;
    this.#maxBytes = options.maxBytes ?? 5_000_000;
    this.#allowed = new Set(options.allowAddresses);
    const resolve = options.resolve ?? ((hostname) => lookup(hostname, { all: true }));

    // The check runs inside the connection's own DNS lookup, so the address that was
    // checked is the address connected to.
    const guardedLookup: LookupFunction = (hostname, lookupOptions, callback) => {
      resolve(hostname).then(
        (addresses) => {
          const bad = addresses.find((entry) => !this.#isAllowedAddress(entry.address));
          const [first] = addresses;
          if (bad || !first) {
            const message = `${hostname} resolves to a non-public address (${bad?.address})`;
            callback(new Refused("address", hostname, message), "");
          } else if (lookupOptions.all) {
            callback(null, addresses);
          } else {
            callback(null, first.address, first.family);
          }
        },
        (error) => callback(error, ""),
      );
    };
    this.#agent = new Agent({ connect: { lookup: guardedLookup } });
  }

  startSite(maxRequests: number): void {
    this.requests = 0;
    this.#requestsLeft = maxRequests;
    this.#stopReason = "request limit for this site reached";
    this.siteHost = null;
  }

  async close(): Promise<void> {
    await this.#agent.close();
  }

  protected async fetch(request: Request, init?: RequestInit): Promise<Response> {
    const url = new URL(request.url);
    if (this.siteHost && !isOnSite(url, this.siteHost)) {
      throw new Refused("off_site", url.href, "on another host");
    }
    return this.#allowedByRobots(url, Object.fromEntries(request.headers), init?.signal);
  }

  /**
   * A script or data request made by a page that is being rendered. It may be on another
   * host. Every other rule applies, and redirects are followed here, one checked hop at a
   * time, so the browser never sees one.
   */
  async subresource(url: URL, headers: Record<string, string>, signal: AbortSignal) {
    let target = url;
    let sent = headers;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await this.#allowedByRobots(target, sent, signal);
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) return response;
      const next = new URL(location, target);
      if (next.origin !== target.origin) {
        const { authorization: _, ...rest } = sent;
        sent = rest;
      }
      target = next;
    }
    throw new Error(`too many redirects: ${url.href}`);
  }

  async #allowedByRobots(url: URL, headers: Record<string, string>, signal?: AbortSignal | null) {
    const robots = await this.#robotsFor(url);
    if (robots.rules.isAllowed(url.href, ROBOTS_TOKEN) === false) {
      throw new Refused("robots", url.href, robots.why);
    }
    return this.#send(url, headers, signal);
  }

  /**
   * RFC 9309: a 4xx robots.txt allows everything. A 5xx or 429 disallows everything.
   * If it cannot be fetched at all, the error goes to the caller and nothing is requested.
   */
  #robotsFor(url: URL): Promise<Robots> {
    const cached = this.#robots.get(url.origin);
    if (cached && Date.now() - cached.readAt < ROBOTS_MAX_AGE_MS) return cached.robots;

    // The promise is cached, so requests made at the same time read robots.txt once.
    const robots = this.#readRobots(url);
    this.#robots.set(url.origin, { readAt: Date.now(), robots });
    robots.catch(() => this.#robots.delete(url.origin));
    return robots;
  }

  async #readRobots(url: URL): Promise<Robots> {
    let target = new URL("/robots.txt", url);
    let response = await this.#send(target, {});
    for (let hop = 0; hop < MAX_ROBOTS_REDIRECTS; hop++) {
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) break;
      target = new URL(location, target);
      response = await this.#send(target, {});
    }

    const { status } = response;
    let body = "User-agent: *\nDisallow: /";
    let why = `robots.txt returned HTTP ${status}, so the whole host is treated as disallowed`;
    if (status >= 200 && status < 300) {
      body = await response.text();
      why = "disallowed by robots.txt";
    } else if (status >= 400 && status < 500 && status !== 429) {
      body = "";
    }
    // The parser only answers for URLs on the origin it was given, even after a redirect.
    const rules = robotsParser(`${url.origin}/robots.txt`, body);

    const crawlDelay = rules.getCrawlDelay(ROBOTS_TOKEN) ?? 0;
    if (crawlDelay > MAX_CRAWL_DELAY_S) {
      const message = `robots.txt asks for ${crawlDelay} s between requests, more than we wait`;
      throw new Refused("robots", url.href, message);
    }
    this.#crawlDelayMs.set(url.hostname, crawlDelay * 1000);
    return { rules, why };
  }

  /**
   * Requests to one host take turns. Without this, requests started together (a browser does
   * that) would all wait the same delay and then go out at once.
   */
  #send(url: URL, headers: Record<string, string>, signal?: AbortSignal | null) {
    const previous = this.#turns.get(url.hostname) ?? Promise.resolve();
    const response = previous.then(() => this.#sendNow(url, headers, signal));
    this.#turns.set(
      url.hostname,
      response.catch(() => {}),
    );
    return response;
  }

  /** Sends one request, without following redirects, and reads the whole body. */
  async #sendNow(url: URL, headers: Record<string, string>, signal?: AbortSignal | null) {
    signal?.throwIfAborted();
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Refused("address", url.href, `not an http or https URL: ${url.href}`);
    }
    // An IP address in the URL is never looked up, so it is checked here.
    const literal = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(literal) && !this.#isAllowedAddress(literal)) {
      throw new Refused("address", url.href, `non-public address: ${literal}`);
    }
    if (this.#requestsLeft <= 0) {
      throw new Refused("limit", url.href, this.#stopReason);
    }
    this.#requestsLeft--;

    const delay = Math.max(this.delayMs, this.#crawlDelayMs.get(url.hostname) ?? 0);
    const lastEnd = this.#lastRequestEnd.get(url.hostname);
    if (lastEnd !== undefined) await sleep(Math.max(0, lastEnd + delay - Date.now()));

    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    this.requests++;
    try {
      const response = await fetch(url, {
        headers: { ...headers, "user-agent": this.#userAgent },
        redirect: "manual",
        dispatcher: this.#agent,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      // The size counted is after decompression.
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > this.#maxBytes) {
          throw new Refused("size", url.href, `response larger than ${this.#maxBytes} bytes`);
        }
        chunks.push(chunk);
      }
      // Too Many Requests: leave this site alone for the rest of the run.
      if (response.status === 429) {
        this.#requestsLeft = 0;
        this.#stopReason = "the site answered HTTP 429, so no more requests were sent";
      }
      return new ResponseWithUrl(Buffer.concat(chunks), {
        status: response.status,
        headers: [...response.headers],
        url: url.href,
      });
    } catch (error) {
      // fetch reports every network problem as "fetch failed" and puts the reason in cause.
      if (error instanceof TypeError && error.cause instanceof Error) throw error.cause;
      throw error;
    } finally {
      this.#lastRequestEnd.set(url.hostname, Date.now());
    }
  }

  #isAllowedAddress(address: string): boolean {
    return this.#allowed.has(address) || isPublicAddress(address);
  }
}
