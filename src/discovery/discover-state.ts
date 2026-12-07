import type pg from "pg";
import { DEFAULT_LIMITS, discoverSite, type Limits, type SiteResult } from "./discover-site.ts";
import type { PoliteHttpClient } from "./polite-client.ts";
import { saveResult } from "./sources.ts";

/**
 * Runs discovery for a state, one district at a time. Districts never checked come first,
 * then the ones checked longest ago, so repeated runs with a limit work through the state.
 * Returns how many districts were selected.
 */
export async function discoverState(
  client: pg.Client,
  http: PoliteHttpClient,
  options: {
    state: string;
    limit?: number;
    limits?: Limits;
    onResult?: (ncesId: string, result: SiteResult) => void;
  },
): Promise<number> {
  const agencies = await client.query<{ nces_id: string; website_url: string | null }>(
    `SELECT a.nces_id, a.website_url
     FROM agencies a LEFT JOIN discovery_outcomes o USING (nces_id)
     WHERE a.state = $1
     ORDER BY o.checked_at NULLS FIRST, a.nces_id
     LIMIT $2`,
    [options.state, options.limit ?? null],
  );

  // On Ctrl+C Crawlee stops the current crawl early. Its partial result must not be saved.
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
  };
  process.once("SIGINT", interrupt);
  try {
    for (const { nces_id: ncesId, website_url: websiteUrl } of agencies.rows) {
      const result = websiteUrl
        ? await discoverSite(http, websiteUrl, options.limits ?? DEFAULT_LIMITS).catch(failed)
        : failed(new Error("no usable website URL in the agency file"));
      if (interrupted) break;
      await saveResult(client, ncesId, result);
      options.onResult?.(ncesId, result);
    }
  } finally {
    process.off("SIGINT", interrupt);
  }
  if (interrupted) throw new Error("Interrupted. The district in progress was not saved.");
  return agencies.rows.length;
}

function failed(error: unknown): SiteResult {
  const message = error instanceof Error ? error.message : String(error);
  return { outcome: "error", message, homeUrl: null, requests: 0, candidates: [] };
}
