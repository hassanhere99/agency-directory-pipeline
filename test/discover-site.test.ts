import { existsSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, discoverSite, type Limits } from "../src/discovery/discover-site.ts";
import type { PoliteClientOptions } from "../src/discovery/polite-client.ts";
import { emailLinks, page, redirect, startSites, text } from "./site.ts";

let sites: Awaited<ReturnType<typeof startSites>>;

beforeAll(async () => {
  sites = await startSites();
});
afterAll(async () => {
  await sites?.close();
});
beforeEach(() => {
  sites.routes.clear();
  sites.requests.length = 0;
});

async function discover(
  path: string,
  options: Partial<PoliteClientOptions> = {},
  limits: Limits = DEFAULT_LIMITS,
) {
  const client = sites.client(options);
  try {
    return await discoverSite(client, sites.at(path), limits);
  } finally {
    await client.close();
  }
}

/** Home, then "Our District", then the staff directory. */
function district(host = "district.test") {
  sites.routes.set(`${host}/`, page("Example District", [["/our-district", "Our District"]]));
  sites.routes.set(
    `${host}/our-district`,
    page("Our District", [["/people/staff-directory", "Staff Directory"]]),
  );
  sites.routes.set(`${host}/people/staff-directory`, page("Staff Directory", [], emailLinks(6)));
}

describe("discoverSite", () => {
  it("follows links to the directory and explains the score", async () => {
    district();

    const result = await discover("district.test/");

    expect(result).toMatchObject({ outcome: "found", message: null, requests: 5 });
    expect(result.candidates).toEqual([
      {
        url: sites.at("district.test/people/staff-directory"),
        score: 28,
        reasons: [
          "link text: staff directory (+10)",
          "URL path: staff directory (+8)",
          "linked from /our-district",
          "page title or heading says staff directory (+5)",
          "page has 6 different email links (+5)",
        ],
        externalHost: null,
      },
    ]);
    expect(sites.paths()).toEqual([
      "district.test/robots.txt",
      "district.test/",
      "district.test/sitemap.xml",
      "district.test/our-district",
      "district.test/people/staff-directory",
    ]);
    expect(new Set(sites.requests.map((request) => request.userAgent))).toEqual(
      new Set(["agency-directory-pipeline/test"]),
    );
  });

  it("reads the same pages again on a second run and leaves nothing on disk", async () => {
    district();
    const client = sites.client();

    const first = await discoverSite(client, sites.at("district.test/"));
    const second = await discoverSite(client, sites.at("district.test/"));
    await client.close();

    expect(second.candidates).toEqual(first.candidates);
    // robots.txt is remembered for the run, the pages are not.
    expect(second.requests).toBe(first.requests - 1);
    expect(existsSync("storage")).toBe(false);
  });

  it("finds a page that only sitemap.xml mentions", async () => {
    sites.routes.set("district.test/", page("Home"));
    const sitemap = (body: string) => ({ headers: { "content-type": "application/xml" }, body });
    sites.routes.set(
      "district.test/sitemap.xml",
      sitemap(
        `<sitemapindex><sitemap><loc>${sites.at("district.test/pages.xml")}</loc></sitemap></sitemapindex>`,
      ),
    );
    sites.routes.set(
      "district.test/pages.xml",
      sitemap(
        `<urlset><url><loc>${sites.at("district.test/staff-directory")}</loc></url></urlset>`,
      ),
    );
    sites.routes.set("district.test/staff-directory", page("Our people"));

    const result = await discover("district.test/");

    expect(result.candidates).toMatchObject([
      { url: sites.at("district.test/staff-directory"), score: 8 },
    ]);
    expect(result.candidates[0]?.reasons).toContain("listed in sitemap.xml");
  });

  it("says nothing_found, and drops dead links", async () => {
    sites.routes.set("district.test/", page("Home", [["/staff-directory", "Staff Directory"]]));

    const result = await discover("district.test/");

    expect(result).toMatchObject({ outcome: "nothing_found", candidates: [] });
  });

  it("reports a home page that fails", async () => {
    expect(await discover("district.test/")).toMatchObject({
      outcome: "error",
      message: "the home page returned HTTP 404",
      homeUrl: null,
    });

    sites.routes.set("broken.test/", { status: 500 });
    const result = await discover("broken.test/");
    expect(result.outcome).toBe("error");
    expect(result.message).toContain("500");
    // One retry, no more.
    expect(sites.paths().filter((path) => path === "broken.test/")).toHaveLength(2);
  });

  it("does not ask again after a 403", async () => {
    sites.routes.set("district.test/", page("Home", [["/staff", "Staff"]]));
    sites.routes.set("district.test/staff", { status: 403 });

    const result = await discover("district.test/");

    expect(sites.paths().filter((path) => path === "district.test/staff")).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: "found",
      message: "pages not read: 1 x request failed",
    });
  });

  it("sends nothing more to a site after a 429", async () => {
    sites.routes.set("district.test/", page("Home", [["/staff", "Staff"]]));
    sites.routes.set("district.test/sitemap.xml", { status: 429 });

    const result = await discover("district.test/");

    expect(sites.paths().at(-1)).toBe("district.test/sitemap.xml");
    expect(result.message).toContain("HTTP 429");
  });

  it("merges a redirect with the page it leads to", async () => {
    sites.routes.set(
      "district.test/",
      page("Home", [
        ["/staff-directory", "Staff Directory"],
        ["/staff", "Staff"],
      ]),
    );
    sites.routes.set("district.test/staff", redirect("/staff-directory"));
    sites.routes.set("district.test/staff-directory", page("Directory"));

    const result = await discover("district.test/");

    expect(result.candidates).toMatchObject([
      { url: sites.at("district.test/staff-directory"), score: 18 },
    ]);
  });

  it("stops at the request limit", async () => {
    const links: [string, string][] = [1, 2, 3, 4, 5].map((n) => [`/staff${n}`, "Staff"]);
    sites.routes.set("district.test/", page("Home", links));

    const result = await discover("district.test/", {}, { maxDepth: 2, maxRequests: 4 });

    expect(sites.requests).toHaveLength(4);
    expect(result.requests).toBe(4);
    expect(result.message).toContain("request limit for this site reached");
  });

  it("fetches no linked pages at depth 0", async () => {
    district();

    await discover("district.test/", {}, { maxDepth: 0, maxRequests: 15 });

    expect(sites.paths()).toEqual([
      "district.test/robots.txt",
      "district.test/",
      "district.test/sitemap.xml",
    ]);
  });

  it("waits between requests to one host", async () => {
    district();

    await discover("district.test/", { delayMs: 120 });

    const gaps = sites.requests.slice(1).map((r, i) => r.at - (sites.requests[i]?.at ?? 0));
    // A few milliseconds of slack for timer rounding.
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(115);
  });

  it("waits 2 s unless told otherwise", () => {
    expect(sites.client({ delayMs: undefined as never }).delayMs).toBe(2000);
  });

  it("gives up on a response over the size limit", async () => {
    sites.routes.set("district.test/", { body: "x".repeat(5000) });

    const result = await discover("district.test/", { maxBytes: 1000 });

    expect(result).toMatchObject({ outcome: "error", message: "response larger than 1000 bytes" });
  });
});

describe("robots.txt", () => {
  it("is obeyed for the whole site", async () => {
    district();
    sites.routes.set("district.test/robots.txt", text("User-agent: *\nDisallow: /"));

    const result = await discover("district.test/");

    expect(result.outcome).toBe("blocked_by_robots");
    expect(result.message).toContain("disallowed by robots.txt");
    expect(sites.paths()).toEqual(["district.test/robots.txt"]);
  });

  it("is obeyed for one page, using the group that names this crawler", async () => {
    district();
    sites.routes.set(
      "district.test/robots.txt",
      text(
        "User-agent: *\nDisallow: /\n\nUser-agent: agency-directory-pipeline\nDisallow: /people/",
      ),
    );

    const result = await discover("district.test/");

    expect(sites.paths()).not.toContain("district.test/people/staff-directory");
    expect(result.outcome).toBe("found");
    expect(result.message).toBe("pages not read: 1 x disallowed by robots.txt");
    expect(result.candidates[0]?.reasons).toContain("not fetched: robots.txt disallows it");
  });

  it.each([503, 429])("blocks the site when it returns %i", async (status) => {
    district();
    sites.routes.set("district.test/robots.txt", text("", status));

    const result = await discover("district.test/");

    expect(result.outcome).toBe("blocked_by_robots");
    expect(result.message).toContain(`HTTP ${status}`);
    expect(sites.paths()).toEqual(["district.test/robots.txt"]);
  });

  it("allows the site when it returns 403", async () => {
    district();
    sites.routes.set("district.test/robots.txt", text("", 403));

    expect((await discover("district.test/")).outcome).toBe("found");
  });

  it("stops everything when it cannot be fetched", async () => {
    district();
    sites.routes.set("district.test/robots.txt", "hang up");

    const result = await discover("district.test/");

    expect(result.outcome).toBe("error");
    expect(new Set(sites.paths())).toEqual(new Set(["district.test/robots.txt"]));
  });

  it("is followed through a redirect", async () => {
    district();
    sites.routes.set("district.test/robots.txt", redirect("/robots-real.txt"));
    sites.routes.set("district.test/robots-real.txt", text("User-agent: *\nDisallow: /"));

    expect((await discover("district.test/")).outcome).toBe("blocked_by_robots");
  });

  it("refuses a site that asks for a very long crawl delay", async () => {
    district();
    sites.routes.set("district.test/robots.txt", text("User-agent: *\nCrawl-delay: 600"));

    const result = await discover("district.test/");

    expect(result.outcome).toBe("blocked_by_robots");
    expect(result.message).toContain("600 s");
  });
});

describe("other hosts", () => {
  it("treats the host the home page redirects to as the site", async () => {
    district("new.test");
    sites.routes.set("old.test/", redirect(sites.at("new.test/")));

    const result = await discover("old.test/");

    expect(result.homeUrl).toBe(sites.at("new.test/"));
    expect(result.candidates).toMatchObject([
      { url: sites.at("new.test/people/staff-directory"), externalHost: null },
    ]);
    expect(sites.paths()).toContain("new.test/robots.txt");
  });

  it("checks robots.txt of the redirect target before fetching it", async () => {
    sites.routes.set("old.test/", redirect(sites.at("new.test/")));
    sites.routes.set("new.test/robots.txt", text("User-agent: *\nDisallow: /"));

    const result = await discover("old.test/");

    expect(result.outcome).toBe("blocked_by_robots");
    expect(sites.paths()).not.toContain("new.test/");
  });

  it("records a directory on another host without requesting it", async () => {
    sites.routes.set(
      "district.test/",
      page("Home", [
        [sites.at("platform.test/district-1"), "Staff Directory"],
        ["/staff-directory", "Staff"],
      ]),
    );
    sites.routes.set("district.test/staff-directory", redirect(sites.at("vendor.test/d/2")));

    const result = await discover("district.test/");

    expect(result.candidates).toMatchObject([
      { url: sites.at("vendor.test/d/2"), externalHost: "vendor.test" },
      { url: sites.at("platform.test/district-1"), externalHost: "platform.test" },
    ]);
    expect(sites.paths().filter((path) => /^(platform|vendor)\.test/.test(path))).toEqual([]);
  });
});

describe("non-public addresses", () => {
  it.each(["http://10.1.2.3/", "http://169.254.169.254/latest/meta-data", "http://[::1]/"])(
    "refuses %s",
    async (url) => {
      const client = sites.client();

      const result = await discoverSite(client, url);
      await client.close();

      expect(result).toMatchObject({ outcome: "error", requests: 0 });
      expect(result.message).toContain("non-public address");
    },
  );

  it("refuses a name that resolves to a private address", async () => {
    const result = await discover("internal.test/");

    expect(result.outcome).toBe("error");
    expect(result.message).toContain("resolves to a non-public address (10.0.0.5)");
  });

  it("refuses localhost with the real resolver and no allow list", async () => {
    const result = await discover("localhost/", {
      allowAddresses: [],
      resolve: undefined as never,
    });

    expect(result.outcome).toBe("error");
    expect(result.message).toContain("non-public address");
    expect(sites.requests).toEqual([]);
  });

  it.each(["http://127.0.0.2/", "http://internal.test/"])(
    "refuses a redirect to %s",
    async (target) => {
      sites.routes.set("district.test/", redirect(target));

      const result = await discover("district.test/");

      expect(result.outcome).toBe("error");
      expect(result.message).toContain("non-public address");
    },
  );
});
