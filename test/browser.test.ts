import { createSocket, type Socket } from "node:dgram";
import { createServer, type Server } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Renderer } from "../src/crawl/browser.ts";
import {
  crawlSource,
  type Page,
  PermanentFailure,
  type Source,
} from "../src/crawl/crawl-source.ts";
import type { PoliteClientOptions } from "../src/discovery/polite-client.ts";
import { redirect, startSites, text } from "./site.ts";

/*
 * The canary listens on 127.0.0.2, which the client refuses as it does any loopback
 * address (tests allow only 127.0.0.1). A browser that reached the network by itself
 * could connect to it, so any contact at all is a failure.
 */
let sites: Awaited<ReturnType<typeof startSites>>;
let canary: { server: Server; udp: Socket; port: number; udpPort: number; hits: string[] };
const renderer = new Renderer("agency-directory-pipeline/test");

beforeAll(async () => {
  sites = await startSites();
  const hits: string[] = [];
  const server = createServer((socket) => {
    hits.push("tcp");
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.2", done));
  const udp = createSocket("udp4");
  udp.on("message", () => hits.push("udp"));
  await new Promise<void>((done) => udp.bind(0, "127.0.0.2", done));
  const { port } = server.address() as { port: number };
  canary = { server, udp, port, udpPort: udp.address().port, hits };
});
afterAll(async () => {
  await renderer.close();
  await sites?.close();
  canary?.udp.close();
  canary?.server.close();
});
beforeEach(() => {
  sites.routes.clear();
  sites.requests.length = 0;
  canary.hits.length = 0;
});

const script = (body: string) => ({
  headers: { "content-type": "application/javascript" },
  body,
});
const json = (value: unknown) => ({
  headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  body: JSON.stringify(value),
});

/** A directory page that is empty until its script runs. */
function app(code: string, head = "") {
  sites.routes.set("district.test/staff", {
    body: `<html><head>${head}</head><body><ul id="list"></ul>
      <script>const add = (t) => list.insertAdjacentHTML("beforeend", "<li>" + t + "</li>");
      ${code}</script></body></html>`,
  });
}

async function crawl(
  source: Partial<Source> = {},
  options: Partial<PoliteClientOptions> = {},
  using = renderer,
) {
  const http = sites.client(options);
  const pages: Page[] = [];
  try {
    const result = await crawlSource(
      { http, renderer: using, signal: new AbortController().signal },
      {
        url: sites.at("district.test/staff"),
        mode: null,
        maxPages: 20,
        maxRequests: 50,
        ...source,
      },
      [],
      async (fetched) => {
        pages.push(fetched);
      },
    );
    return { ...result, pages };
  } finally {
    await http.close();
  }
}

describe("browser sandbox", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const refuseToStart = () =>
    vi.spyOn(chromium, "launch").mockRejectedValue(new Error("no usable sandbox"));

  it("is asked for by default, and a failed launch fails the district without a retry", async () => {
    vi.stubEnv("CRAWL_BROWSER_SANDBOX", undefined);
    const launch = refuseToStart();
    const own = new Renderer("agency-directory-pipeline/test");
    app("");

    const failure = await crawl({}, {}, own).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PermanentFailure);
    expect(String(failure)).toContain("no usable sandbox");
    expect(String(failure)).toContain("CRAWL_BROWSER_SANDBOX=off");
    expect(String(failure)).toContain("read your files");
    // One launch: nothing tried again without the sandbox.
    expect(launch.mock.calls).toMatchObject([[{ chromiumSandbox: true }]]);
    await own.close();
  });

  it.each([
    ["off", false],
    ["false", true],
    ["", true],
  ])("with CRAWL_BROWSER_SANDBOX=%j is %j", async (value, sandbox) => {
    vi.stubEnv("CRAWL_BROWSER_SANDBOX", value);
    const launch = refuseToStart();
    const own = new Renderer("agency-directory-pipeline/test");
    app("");

    await expect(crawl({}, {}, own)).rejects.toThrow("did not start");

    expect(launch.mock.calls).toMatchObject([[{ chromiumSandbox: sandbox }]]);
    await own.close();
  });
});

describe("browser fallback", () => {
  it("renders a page drawn by JavaScript and follows the links it draws", async () => {
    app(`fetch("/people" + location.search).then((r) => r.json()).then((names) => {
        names.forEach(add);
        if (!location.search) add('<a href="?page=2">2</a>');
      });`);
    sites.routes.set(
      "district.test/staff?page=2",
      sites.routes.get("district.test/staff") as never,
    );
    sites.routes.set("district.test/people", json(["Pat Example"]));
    sites.routes.set("district.test/people?page=2", json(["Sam Example"]));

    const result = await crawl();

    expect(result.notes).toBeNull();
    expect(result.pages.map((page) => page.fetchedWith)).toEqual(["browser", "browser"]);
    expect(result.pages[0]?.rendered).toContain("<li>Pat Example</li>");
    expect(result.pages[1]?.rendered).toContain("<li>Sam Example</li>");
    // The document is fetched once: the browser is given the copy we already have.
    expect(sites.paths().filter((path) => path === "district.test/staff")).toHaveLength(1);
  });

  it("leaves signals to the worker", async () => {
    const own = new Renderer("agency-directory-pipeline/test");
    const listeners = () =>
      ["SIGINT", "SIGTERM", "SIGHUP"].map((name) => process.listenerCount(name));
    const before = listeners();
    const http = sites.client();
    http.startSite(1);

    await own.render(
      http,
      { url: sites.at("district.test/"), status: 200, headers: {}, body: Buffer.from("x") },
      new AbortController().signal,
    );

    expect(listeners()).toEqual(before);
    await own.close();
    await http.close();
  });

  it("is not used when told to stay static, and is used when told to render", async () => {
    app(`add("drawn")`);
    expect((await crawl({ mode: "static" })).pages[0]?.rendered).toBeNull();

    sites.routes.set("district.test/staff", {
      body: `<body>a@example.org b@example.org c@example.org <script></script></body>`,
    });
    expect((await crawl()).pages[0]?.fetchedWith).toBe("static");
    expect((await crawl({ mode: "browser" })).pages[0]?.fetchedWith).toBe("browser");
  });

  it("asks for no images, styles, fonts, frames or media", async () => {
    app(
      `add("x")`,
      `<link rel="stylesheet" href="/a.css"><link rel="preload" as="font" href="/a.woff2"
        crossorigin>`,
    );
    sites.routes.set("district.test/staff", {
      body: `${(sites.routes.get("district.test/staff") as { body: string }).body}
        <img src="/a.png"><iframe src="/frame"></iframe><video src="/a.mp4"></video>`,
    });

    await crawl();

    expect(sites.paths()).toEqual(["district.test/robots.txt", "district.test/staff"]);
  });
});

describe("browser fallback: the rules still apply", () => {
  it("obeys robots.txt for scripts and data, on this host and others", async () => {
    sites.routes.set("district.test/robots.txt", text("User-agent: *\nDisallow: /private/"));
    sites.routes.set("cdn.test/robots.txt", text("User-agent: *\nDisallow: /"));
    sites.routes.set("district.test/private/data", json(["secret"]));
    app(`fetch("/private/data").catch(() => add("refused"));`);
    sites.routes.set("district.test/staff", {
      body: `${(sites.routes.get("district.test/staff") as { body: string }).body}
        <script src="${sites.at("cdn.test/lib.js")}"></script>`,
    });

    const result = await crawl();

    expect(sites.paths()).not.toContain("district.test/private/data");
    expect(sites.paths()).not.toContain("cdn.test/lib.js");
    expect(sites.paths()).toContain("cdn.test/robots.txt");
    expect(result.notes).toContain("disallowed by robots.txt");
    expect(result.pages[0]?.rendered).toContain("<li>refused</li>");
  });

  it("runs a script from another host that allows it", async () => {
    sites.routes.set("cdn.test/lib.js", script(`add("from cdn")`));
    app("");
    sites.routes.set("district.test/staff", {
      body: `${(sites.routes.get("district.test/staff") as { body: string }).body}
        <script src="${sites.at("cdn.test/lib.js")}"></script>`,
    });

    expect((await crawl()).pages[0]?.rendered).toContain("<li>from cdn</li>");
  });

  it("refuses requests and redirects to loopback and private addresses", async () => {
    const loopback = `http://127.0.0.2:${canary.port}`;
    sites.routes.set("district.test/to-loopback", redirect(`${loopback}/redirected`));
    sites.routes.set("district.test/to-private", redirect("http://internal.test/x"));
    app(`
      const tryIt = (url) => fetch(url, { mode: "no-cors" }).then(
        () => add("REACHED " + url), () => add("refused"));
      tryIt("${loopback}/direct");
      tryIt("http://10.0.0.5/");
      tryIt("http://169.254.169.254/latest/meta-data");
      tryIt("${sites.at("internal.test/x")}");
      tryIt("/to-loopback");
      tryIt("/to-private");
      const s = document.createElement("script");
      s.src = "${loopback}/script.js";
      document.body.append(s);
    `);

    const result = await crawl();

    expect(result.pages[0]?.rendered).not.toContain("<li>REACHED");
    expect(result.pages[0]?.rendered?.match(/<li>refused<\/li>/g)).toHaveLength(6);
    expect(result.notes).toContain("non-public address");
    expect(canary.hits).toEqual([]);
  });

  it("gives the browser no way around: sockets, workers, frames, popups, beacons", async () => {
    const loopback = `127.0.0.2:${canary.port}`;
    // Its own name, for the things that go to the browser's own network and get dropped.
    sites.routes.set("district.test/sw.js", script(`fetch("http://${loopback}/sw")`));
    sites.routes.set(
      "district.test/worker.js",
      script(`
        fetch("http://${loopback}/worker").catch(() => {});
        try { new WebSocket("ws://${loopback}/worker-socket"); } catch {}
        postMessage("ran");
      `),
    );
    app(
      `
      new WebSocket("ws://${loopback}/socket");
      new WebSocket("ws://district.test:${sites.port}/socket");
      navigator.serviceWorker?.register("/sw.js").catch(() => {});
      new Worker("/worker.js").onmessage = () => add("worker ran");
      navigator.sendBeacon("http://${loopback}/beacon", "x");
      window.open("http://${loopback}/popup");
      const frame = document.createElement("iframe");
      frame.src = "http://${loopback}/frame";
      document.body.append(frame);
      new Image().src = "http://${loopback}/image";
      fetch("/save", { method: "POST", body: "x" }).catch(() => add("post refused"));
      if (globalThis.RTCPeerConnection) add("HAS RTC");
      const empty = document.createElement("iframe");
      document.body.append(empty);
      const Peer = empty.contentWindow.RTCPeerConnection;
      if (Peer) {
        const peer = new Peer({ iceServers: [{ urls: "stun:127.0.0.2:${canary.udpPort}" }] });
        peer.createDataChannel("x");
        peer.createOffer().then((offer) => peer.setLocalDescription(offer));
      }
      setTimeout(() => { location.href = "http://${loopback}/navigate"; }, 100);
      fetch("/slow-enough");
    `,
      `<link rel="preconnect" href="http://${loopback}">
       <link rel="prefetch" href="http://${loopback}/prefetch">
       <link rel="dns-prefetch" href="http://${loopback}">`,
    );

    const result = await crawl();
    await sleep(500);

    const rendered = result.pages[0]?.rendered;
    expect(rendered).toContain("worker ran");
    expect(rendered).toContain("post refused");
    expect(rendered).not.toContain("<li>HAS RTC");
    expect(canary.hits).toEqual([]);
    // Something did try the browser's own network, and ran into the dead end.
    expect(renderer.escaped).toBeGreaterThan(0);
    expect(sites.paths()).not.toContain("district.test/save");
    expect(sites.paths()).not.toContain("district.test/socket");
    expect(sites.paths()).not.toContain("district.test/sw.js");
  });

  it("waits between requests the page makes at the same time", async () => {
    app(`for (const n of [1, 2, 3, 4]) fetch("/data" + n).then(() => add(n));`);

    await crawl({}, { delayMs: 150 });

    const gaps = sites.requests.slice(1).map((r, i) => r.at - (sites.requests[i]?.at ?? 0));
    expect(sites.requests).toHaveLength(6);
    // A few milliseconds of slack for timer rounding.
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(145);
  });

  it("counts the page's requests against the request cap", async () => {
    app(`for (let n = 0; n < 20; n++) fetch("/data" + n);`);

    await expect(crawl({ maxRequests: 5 })).rejects.toThrow("request limit");

    expect(sites.requests).toHaveLength(5);
  });

  it("applies the size limit to what the page asks for", async () => {
    sites.routes.set("district.test/big", json("x".repeat(5000)));
    app(`fetch("/big").catch(() => add("refused"));`);

    const result = await crawl({}, { maxBytes: 2000 });

    expect(result.notes).toContain("larger than 2000 bytes");
    expect(result.pages[0]?.rendered).toContain("<li>refused</li>");
  });

  it("is tried again when the page's data request fails", async () => {
    sites.routes.set("district.test/data", { status: 503 });
    app(`fetch("/data");`);

    await expect(crawl()).rejects.toThrow("HTTP 503");
  });
});
