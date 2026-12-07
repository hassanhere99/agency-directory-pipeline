import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Renderer } from "../src/crawl/browser.ts";
import {
  crawlSource,
  type Page,
  PermanentFailure,
  type SavedPage,
  type Source,
} from "../src/crawl/crawl-source.ts";
import type { PoliteClientOptions } from "../src/discovery/polite-client.ts";
import { page, redirect, startSites, text } from "./site.ts";

let sites: Awaited<ReturnType<typeof startSites>>;
const renderer = new Renderer("agency-directory-pipeline/test");

beforeAll(async () => {
  sites = await startSites();
});
afterAll(async () => {
  await renderer.close();
  await sites?.close();
});
beforeEach(() => {
  sites.routes.clear();
  sites.requests.length = 0;
});

async function crawl(
  source: Partial<Source> = {},
  saved: SavedPage[] = [],
  options: Partial<PoliteClientOptions> = {},
) {
  const http = sites.client(options);
  const pages: Page[] = [];
  try {
    const result = await crawlSource(
      { http, renderer, signal: new AbortController().signal },
      {
        url: sites.at("district.test/staff"),
        mode: "static",
        maxPages: 20,
        maxRequests: 50,
        ...source,
      },
      saved,
      async (fetched) => {
        pages.push(fetched);
      },
    );
    return { ...result, pages };
  } finally {
    await http.close();
  }
}

const numbered = (count: number) => {
  const links: [string, string][] = Array.from({ length: count }, (_, i) => [
    `/staff?page=${i + 1}`,
    `${i + 1}`,
  ]);
  sites.routes.set("district.test/staff", page("Staff", links));
  for (let n = 2; n <= count; n++) {
    sites.routes.set(`district.test/staff?page=${n}`, page(`Staff ${n}`, links));
  }
};
const fetched = () => sites.paths().filter((path) => !path.endsWith("/robots.txt"));

describe("static crawl", () => {
  it("fetches the page and each pagination page once", async () => {
    numbered(3);

    const result = await crawl();

    expect(result).toMatchObject({ truncated: false, notes: null });
    expect(fetched()).toEqual([
      "district.test/staff",
      "district.test/staff?page=2",
      "district.test/staff?page=3",
    ]);
    expect(result.pages[0]).toMatchObject({ status: 200, fetchedWith: "static", rendered: null });
    expect(result.pages[0]?.body.toString()).toContain("<title>Staff</title>");
  });

  it("stops at the page cap and says so", async () => {
    numbered(5);

    const result = await crawl({ maxPages: 2 });

    expect(result.truncated).toBe(true);
    expect(result.pages).toHaveLength(2);
    expect(fetched()).toHaveLength(2);
  });

  it("stops at the request cap and says so", async () => {
    numbered(5);

    // robots.txt and two pages.
    const result = await crawl({ maxRequests: 3 });

    expect(result.truncated).toBe(true);
    expect(sites.requests).toHaveLength(3);
    expect(result.notes).toContain("request limit");
  });

  it("does not fetch saved pages again, but follows their links", async () => {
    numbered(3);
    const saved: SavedPage[] = [1, 2].map((n) => ({
      url: sites.at(n === 1 ? "district.test/staff" : "district.test/staff?page=2"),
      finalUrl: sites.at(n === 1 ? "district.test/staff" : "district.test/staff?page=2"),
      nextUrls: [sites.at(`district.test/staff?page=${n + 1}`)],
      fetchedWith: "static",
      problems: [],
    }));

    const result = await crawl({}, saved);

    expect(fetched()).toEqual(["district.test/staff?page=3"]);
    expect(result.pages).toHaveLength(1);
  });

  it("saves a file that is not HTML", async () => {
    sites.routes.set("district.test/staff", {
      headers: { "content-type": "application/pdf" },
      body: "%PDF-1.4 synthetic",
    });

    const result = await crawl({ mode: null });

    expect(result.pages).toMatchObject([{ html: null, nextUrls: [] }]);
  });

  it("fails for good on 404, 403 and a redirect to another host", async () => {
    await expect(crawl()).rejects.toThrow(
      new PermanentFailure("the directory page returned HTTP 404"),
    );

    sites.routes.set("district.test/staff", { status: 403 });
    await expect(crawl()).rejects.toThrow(new PermanentFailure("HTTP 403"));

    sites.routes.set("district.test/staff", redirect(sites.at("vendor.test/d")));
    await expect(crawl()).rejects.toThrow("redirects to another host");
    expect(sites.paths()).not.toContain("vendor.test/d");
  });

  it.each([500, 503, 429])("asks to be tried again on HTTP %i", async (status) => {
    numbered(3);
    sites.routes.set("district.test/staff?page=2", { status });

    const failure = await crawl().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PermanentFailure);
    expect(String(failure)).toContain(`HTTP ${status}`);
  });
});

describe("static crawl: robots.txt and addresses", () => {
  it("obeys robots.txt for the directory page", async () => {
    numbered(2);
    sites.routes.set("district.test/robots.txt", text("User-agent: *\nDisallow: /staff"));

    await expect(crawl()).rejects.toThrow("disallowed by robots.txt");
    expect(sites.paths()).toEqual(["district.test/robots.txt"]);
  });

  it("obeys robots.txt for a pagination page", async () => {
    numbered(2);
    sites.routes.set("district.test/robots.txt", text("User-agent: *\nDisallow: /*page="));

    const result = await crawl();

    expect(result.notes).toBe("1 x disallowed by robots.txt");
    expect(fetched()).toEqual(["district.test/staff"]);
  });

  it.each(["http://10.0.0.1/", "http://169.254.169.254/", "http://127.0.0.2/"])(
    "refuses to crawl %s",
    async (url) => {
      await expect(crawl({ url })).rejects.toThrow("non-public address");
      expect(sites.requests).toEqual([]);
    },
  );

  it("refuses a name that resolves to a private address", async () => {
    await expect(crawl({ url: sites.at("internal.test/staff") })).rejects.toThrow(
      "resolves to a non-public address",
    );
  });
});
