import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type PoliteClientOptions, PoliteHttpClient } from "../src/discovery/polite-client.ts";

export type Reply =
  | { status?: number; headers?: Record<string, string>; body?: string }
  | "hang up";

/**
 * Synthetic sites on one local server. Routes are keyed by host name and path, such as
 * "district.test/staff". Anything not listed is a 404.
 */
export async function startSites() {
  const routes = new Map<string, Reply>();
  const requests: { url: string; at: number; userAgent: string | undefined }[] = [];

  const server = createServer((request, response: ServerResponse) => {
    const url = `${request.headers.host?.split(":")[0]}${request.url}`;
    requests.push({ url, at: Date.now(), userAgent: request.headers["user-agent"] });
    const reply = routes.get(url) ?? { status: 404 };
    if (reply === "hang up") {
      request.socket.destroy();
      return;
    }
    response.writeHead(reply.status ?? 200, { "content-type": "text/html", ...reply.headers });
    response.end(reply.body ?? "");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const at = (path: string) => `http://${path.replace(/^([^/]+)/, `$1:${port}`)}`;

  return {
    routes,
    requests,
    port,
    /** "district.test/staff" as a URL on this server. */
    at,
    paths: () => requests.map((request) => request.url),
    /** A client that can reach this server, and nothing else that is not public. */
    client: (options: Partial<PoliteClientOptions> = {}) =>
      new PoliteHttpClient({
        userAgent: "agency-directory-pipeline/test",
        delayMs: 0,
        allowAddresses: ["127.0.0.1"],
        // Every .test name is this server, except one that points inside a private network.
        resolve: async (hostname) => {
          if (!hostname.endsWith(".test")) throw new Error(`no such host: ${hostname}`);
          const address = hostname === "internal.test" ? "10.0.0.5" : "127.0.0.1";
          return [{ address, family: 4 }];
        },
        ...options,
      }),
    close: () => new Promise((done) => server.close(done)),
  };
}

export const page = (title: string, links: [href: string, text: string][] = [], extra = "") => ({
  body: `<html><head><title>${title}</title></head><body>
    ${links.map(([href, text]) => `<a href="${href}">${text}</a>`).join("\n")}
    ${extra}</body></html>`,
});

export const emailLinks = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => `<a href="mailto:person${i}@example.org">Person ${i}</a>`,
  ).join("\n");

export const text = (body: string, status = 200): Reply => ({
  status,
  headers: { "content-type": "text/plain" },
  body,
});

export const redirect = (location: string): Reply => ({ status: 301, headers: { location } });
