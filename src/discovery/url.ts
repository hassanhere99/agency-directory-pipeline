/**
 * When two URLs count as the same page. Ignored: http against https, a leading "www.",
 * letter case in the host, a trailing slash and the #fragment. Kept: the path (case
 * sensitive), the query string and a non-default port.
 */
export function urlKey(url: URL): string {
  return `${bareHost(url.host)}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

/** True for the site's own host and any subdomain of it. */
export function isOnSite(url: URL, siteHost: string): boolean {
  const host = bareHost(url.hostname);
  const site = bareHost(siteHost);
  return host === site || host.endsWith(`.${site}`);
}

function bareHost(host: string): string {
  return host.replace(/^www\./, "");
}
