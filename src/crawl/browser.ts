import { createServer, type Server } from "node:net";
import { stripVTControlCharacters } from "node:util";
import { NonRetryableError } from "@crawlee/cheerio";
import { type Browser, chromium, type Request as PageRequest, type Route } from "playwright-core";
import { type PoliteHttpClient, Refused } from "../discovery/polite-client.ts";

const RENDER_TIMEOUT_MS = 120_000;
const ALLOWED_TYPES = new Set(["script", "xhr", "fetch"]);
/** Headers that describe the transfer we already undid, or would let the site keep state. */
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "set-cookie",
]);

/** Chromium could not be launched. Asking again would give the same answer. */
export class BrowserNotStarted extends NonRetryableError {}

export type Fetched = {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Buffer;
};

export type Rendered = {
  html: string;
  /** Requests that were refused or failed, which may leave the page incomplete. */
  problems: string[];
};

/**
 * Renders a page that was already fetched. The browser has no network of its own: it is
 * given a proxy that drops every connection, and the only way anything arrives is a request
 * we intercept and answer from the guarded client.
 */
export class Renderer {
  #started: Promise<{ browser: Browser; deadEnd: Server }> | null = null;
  #userAgent: string;
  /** On unless CRAWL_BROWSER_SANDBOX is "off". Never turned off by a failed launch. */
  readonly sandbox = process.env.CRAWL_BROWSER_SANDBOX !== "off";
  /** Connections the browser tried to make by itself. All were dropped. */
  escaped = 0;
  /** Scripts already fetched for the current district, so each is requested once. */
  scripts = new Map<string, Fetched>();

  constructor(userAgent: string) {
    this.#userAgent = userAgent;
  }

  async render(http: PoliteHttpClient, document: Fetched, signal: AbortSignal): Promise<Rendered> {
    this.#started ??= this.#start();
    const { browser } = await this.#started;
    const context = await browser.newContext({
      userAgent: this.#userAgent,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    const problems: string[] = [];
    // Set when what is on screen cannot be trusted as the page.
    let incomplete: Error | null = null;
    let waiting = 0;
    const abort = new AbortController();
    const stop = AbortSignal.any([signal, abort.signal]);

    try {
      await context.routeWebSocket(/.*/, (socket) => socket.close());
      // UDP does not go through a proxy, so the page does not get these.
      await context.addInitScript(() => {
        for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) {
          Reflect.deleteProperty(globalThis, name);
        }
      });
      const page = await context.newPage();
      let documentServed = false;

      const answer = async (route: Route, request: PageRequest) => {
        const url = new URL(request.url());
        if (request.isNavigationRequest()) {
          // The one document is the one we have. Frames, popups and pages a script moves
          // to get "204 No Content", which leaves the page as it is. Aborting would
          // replace it with the browser's error page.
          // A popup's first request has no frame yet, and asking for it throws.
          const isPage = frameOf(request) === page.mainFrame();
          if (isPage && !documentServed && url.href === document.url) {
            documentServed = true;
            return fulfill(route, document);
          }
          if (isPage) problems.push("a script tried to load another page");
          return route.fulfill({ status: 204 });
        }
        if (!ALLOWED_TYPES.has(request.resourceType())) return route.abort();
        if (request.method() !== "GET") {
          problems.push(`${request.method()} requests are not sent`);
          return route.abort();
        }
        waiting++;
        try {
          const isScript = request.resourceType() === "script";
          let response = isScript ? this.scripts.get(url.href) : undefined;
          if (!response) {
            response = await get(http, url, await request.allHeaders(), stop);
            if (!isScript && (response.status === 429 || response.status >= 500)) {
              incomplete ??= new Error(`${url.href} returned HTTP ${response.status}`);
            } else if (isScript && response.status === 200) {
              this.scripts.set(url.href, response);
            }
          }
          await fulfill(route, response);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (error instanceof Refused && error.reason !== "limit") {
            problems.push(reason);
          } else {
            incomplete ??= error instanceof Error ? error : new Error(reason);
          }
          await route.abort().catch(() => {});
        } finally {
          waiting--;
        }
      };
      // An error thrown out of a route handler would end the whole process.
      await context.route("**/*", (route, request) =>
        answer(route, request).catch(() => route.abort().catch(() => {})),
      );

      await page.goto(document.url, { timeout: RENDER_TIMEOUT_MS });
      // A page that polls never goes quiet. That is fine if nothing of ours is still waiting.
      await page.waitForLoadState("networkidle", { timeout: RENDER_TIMEOUT_MS }).catch(() => {});
      if (waiting > 0) throw new Error("the page was still loading when the time ran out");
      if (incomplete) throw incomplete;
      return { html: await page.content(), problems };
    } finally {
      abort.abort();
      await context.close();
    }
  }

  async close(): Promise<void> {
    if (!this.#started) return;
    // A launch that failed was reported by render(), and left nothing to close.
    const started = await this.#started.catch(() => null);
    this.#started = null;
    if (!started) return;
    const { browser, deadEnd } = started;
    await browser.close();
    await new Promise((done) => deadEnd.close(done));
  }

  async #start() {
    const deadEnd = createServer((socket) => {
      this.escaped++;
      socket.destroy();
    });
    await new Promise<void>((done) => deadEnd.listen(0, "127.0.0.1", done));
    const { port } = deadEnd.address() as { port: number };
    // Playwright also sends loopback addresses to the proxy, which Chromium would not.
    // With a proxy set, Chromium also sends no WebTransport traffic, even from a worker.
    // That was checked by hand on Chromium 153, not by a test.
    const launch = chromium.launch({
      // Playwright's default is off. The pages rendered here are not trusted.
      chromiumSandbox: this.sandbox,
      // By default Playwright ends the process on these, before the worker can put its job
      // back. close() shuts the browser down instead.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      proxy: { server: `http://127.0.0.1:${port}` },
      args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    const browser = await launch.catch((error: Error) => {
      deadEnd.close();
      throw new BrowserNotStarted(launchFailure(this.sandbox, error));
    });
    return { browser, deadEnd };
  }
}

function launchFailure(sandbox: boolean, error: Error): string {
  // Playwright's message goes on for pages. The line Chromium wrote says why.
  const lines = stripVTControlCharacters(error.message).split("\n");
  const logged = lines.find((line) => line.includes(":ERROR:"))?.replace(/^.*:ERROR:\S+ /, "");
  const cause = logged ?? lines[0];
  if (!sandbox) return `Chromium did not start: ${cause}`;
  return (
    `Chromium did not start with its sandbox: ${cause}\n` +
    "If the sandbox cannot start here (running as root, some containers and CI runners), " +
    "you can set CRAWL_BROWSER_SANDBOX=off. A browser bug in a hostile page could then run " +
    "code as your user: read your files and reach your network, bypassing every crawl rule."
  );
}

function frameOf(request: PageRequest) {
  try {
    return request.frame();
  } catch {
    return null;
  }
}

/** One script or data request, made by us on the page's behalf. No cookies are sent. */
async function get(
  http: PoliteHttpClient,
  url: URL,
  browserHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<Fetched> {
  // accept-encoding is dropped so that we only ask for what our client can decompress.
  const dropped = /^(:|sec-|cookie$|host$|accept-encoding$)/i;
  const headers = Object.fromEntries(
    Object.entries(browserHeaders).filter(([name]) => !dropped.test(name)),
  );
  const response = await http.subresource(url, headers, signal);
  return {
    url: url.href,
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: Buffer.from(await response.arrayBuffer()),
  };
}

function fulfill(route: Route, response: Fetched): Promise<void> {
  const headers = Object.fromEntries(
    Object.entries(response.headers).filter(([name]) => !DROPPED_RESPONSE_HEADERS.has(name)),
  );
  return route.fulfill({ status: response.status, headers, body: response.body });
}
