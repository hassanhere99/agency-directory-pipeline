import type { CheerioAPI } from "cheerio";

// Query parameters that hold a page number or offset, such as ?page=2 or ?const_page=2.
const PAGE_PARAM = /^(page|pg|paged|pagenum|pagenumber|offset|start|\w+_page)$/i;
const OFFSET_PARAM = /^(offset|start)$/i;
const PAGE_PATH = /\/page\/(\d+)\/?$/i;

/**
 * Links to other pages of the same listing. Two styles are followed, both only to the same
 * path on the same host:
 *   - rel="next" on a link or anchor, with any query string
 *   - numbered links, where only a page parameter or a /page/N ending differs
 * Buttons, "load more", infinite scroll, form posts and A to Z tabs are not followed.
 */
export function paginationLinks($: CheerioAPI, pageUrl: URL): string[] {
  const base = URL.parse($("base[href]").attr("href") ?? "", pageUrl.href) ?? pageUrl;
  const found = new Set<string>();
  for (const element of $("a[href], link[href][rel~='next']").toArray()) {
    const url = URL.parse(($(element).attr("href") ?? "").trim(), base.href);
    if (!url || url.host !== pageUrl.host || !/^https?:$/.test(url.protocol)) continue;
    if (path(url) !== path(pageUrl)) continue;
    const next = ($(element).attr("rel") ?? "").split(/\s+/).includes("next");
    if (!next && !(hasPageNumber(url) && otherParams(url) === otherParams(pageUrl))) continue;
    url.hash = "";
    found.add(firstPageAsPlain(url).href);
  }
  found.delete(firstPageAsPlain(new URL(pageUrl)).href);
  return [...found];
}

function path(url: URL): string {
  return url.pathname.replace(PAGE_PATH, "").replace(/\/+$/, "");
}

function hasPageNumber(url: URL): boolean {
  const inQuery = [...url.searchParams].some(([k, v]) => PAGE_PARAM.test(k) && /^\d+$/.test(v));
  return inQuery || PAGE_PATH.test(url.pathname);
}

function otherParams(url: URL): string {
  const others = [...url.searchParams].filter(([key]) => !PAGE_PARAM.test(key));
  return new URLSearchParams(others.sort()).toString();
}

/** ?page=1, ?offset=0 and /page/1 are the first page again, which is the URL without them. */
function firstPageAsPlain(url: URL): URL {
  for (const [key, value] of [...url.searchParams]) {
    if (PAGE_PARAM.test(key) && value === (OFFSET_PARAM.test(key) ? "0" : "1")) {
      url.searchParams.delete(key);
    }
  }
  if (PAGE_PATH.exec(url.pathname)?.[1] === "1") {
    url.pathname = url.pathname.replace(PAGE_PATH, "") || "/";
  }
  return url;
}
