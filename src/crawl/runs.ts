import type pg from "pg";
import type { PgBoss } from "pg-boss";
import { CCD_NOT_OPERATING_STATUSES } from "../agencies/ccd-columns.ts";
import { normaliseContent } from "./content.ts";
import type { Page } from "./crawl-source.ts";
import { saveBlob, sha256 } from "./store.ts";

export const CRAWL_QUEUE = "crawl-district";
export const DEFAULT_MAX_PAGES = 20;
export const DEFAULT_MAX_REQUESTS = 200;

export type EnqueueOptions = {
  state: string;
  limit?: number;
  confirmedOnly?: boolean;
  includeClosed?: boolean;
  maxPages?: number;
  maxRequests?: number;
};
export type CrawlJob = { runId: number; ncesId: string };
export type EnqueueReport = {
  runId: number;
  queued: number;
  noSource: string[];
  alreadyQueued: string[];
  notOperating: number;
};

/**
 * Starts a run: one job for each district that has a URL to crawl. The rows and the jobs are
 * written in one transaction. The client must not be shared with anything else meanwhile.
 */
export async function enqueueRun(
  client: pg.Client,
  boss: PgBoss,
  options: EnqueueOptions,
): Promise<EnqueueReport> {
  const db = { executeSql: (text: string, values?: unknown[]) => client.query(text, values) };
  await client.query("BEGIN");
  try {
    const run = await client.query<{ id: number }>(
      "INSERT INTO crawl_runs (state, max_pages, max_requests) VALUES ($1, $2, $3) RETURNING id",
      [
        options.state,
        options.maxPages ?? DEFAULT_MAX_PAGES,
        options.maxRequests ?? DEFAULT_MAX_REQUESTS,
      ],
    );
    const runId = run.rows[0]?.id as number;
    const closed = options.includeClosed ? [] : CCD_NOT_OPERATING_STATUSES;
    const notOperating = await client.query(
      `INSERT INTO crawl_districts (run_id, nces_id, outcome, reason)
       SELECT $1, nces_id, 'not_operating', status FROM agencies
       WHERE state = $2 AND lower(status) = ANY($3)`,
      [runId, options.state, closed],
    );
    // The confirmed URL wins, else the best candidate on the district's own site.
    // Districts queued longest ago come first, so repeated runs with a limit work through
    // the state.
    const districts = await client.query<{
      nces_id: string;
      url: string | null;
      fetch_mode: string | null;
    }>(
      `SELECT a.nces_id,
              COALESCE(c.url, CASE WHEN $3 THEN NULL ELSE s.url END) AS url,
              m.mode AS fetch_mode
       FROM agencies a
       LEFT JOIN source_confirmations c USING (nces_id)
       LEFT JOIN source_fetch_modes m USING (nces_id)
       LEFT JOIN LATERAL (
         SELECT url FROM source_candidates
         WHERE nces_id = a.nces_id AND external_host IS NULL ORDER BY rank LIMIT 1
       ) s ON true
       WHERE a.state = $1 AND lower(COALESCE(a.status, '')) <> ALL($2)
       ORDER BY (SELECT max(run_id) FROM crawl_districts d
                 WHERE d.nces_id = a.nces_id AND d.job_id IS NOT NULL) NULLS FIRST, a.nces_id`,
      [options.state, closed, options.confirmedOnly ?? false],
    );
    // The limit counts districts that have a URL. Every district without one is listed.
    let toQueue = options.limit ?? Number.POSITIVE_INFINITY;
    const selected = districts.rows.filter((row) => !row.url || toQueue-- > 0);

    const report: EnqueueReport = {
      runId,
      queued: 0,
      noSource: [],
      alreadyQueued: [],
      notOperating: notOperating.rowCount ?? 0,
    };
    for (const { nces_id: ncesId, url, fetch_mode: fetchMode } of selected) {
      let outcome = "no_source";
      let jobId: string | null = null;
      let reason: string | null = options.confirmedOnly
        ? "no confirmed URL"
        : "no confirmed URL and no candidate on the district's own site";
      if (url) {
        const job: CrawlJob = { runId, ncesId };
        // The queue allows one unfinished job per district, and returns null otherwise.
        jobId = await boss.send(CRAWL_QUEUE, job, { singletonKey: ncesId, db });
        outcome = jobId ? "pending" : "already_queued";
        reason = jobId ? null : "an earlier run has not finished this district";
      }
      if (outcome === "pending") report.queued++;
      else if (outcome === "no_source") report.noSource.push(ncesId);
      else report.alreadyQueued.push(ncesId);
      await client.query(
        `INSERT INTO crawl_districts (run_id, nces_id, outcome, job_id, url, fetch_mode, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [runId, ncesId, outcome, jobId, url, fetchMode, reason],
      );
    }
    await client.query("COMMIT");
    return report;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/** Writes the bytes first, then the row, so a row never points at a file that is missing. */
export async function savePage(
  client: pg.Client,
  dataDir: string,
  { runId, ncesId }: CrawlJob,
  page: Page,
): Promise<void> {
  const rawHash = await saveBlob(dataDir, page.body);
  const renderedHash =
    page.rendered === null ? null : await saveBlob(dataDir, Buffer.from(page.rendered));
  const contentHash = page.html === null ? rawHash : sha256(normaliseContent(page.html));
  const ok = page.status >= 200 && page.status < 300;

  await client.query(
    `WITH previous AS (
       SELECT content_sha256 FROM page_fetches
       WHERE nces_id = $2 AND url = $3 AND run_id < $1 AND status BETWEEN 200 AND 299
       ORDER BY run_id DESC LIMIT 1
     )
     INSERT INTO page_fetches (run_id, nces_id, url, final_url, status, fetched_with,
       raw_sha256, rendered_sha256, content_sha256, next_urls, change, problems)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
       CASE WHEN NOT $11 THEN NULL
            WHEN NOT EXISTS (SELECT 1 FROM previous) THEN 'new'
            WHEN (SELECT content_sha256 FROM previous) = $9 THEN 'unchanged'
            ELSE 'changed' END,
       $12)
     ON CONFLICT (run_id, nces_id, url) DO UPDATE SET
       final_url = excluded.final_url, status = excluded.status,
       fetched_with = excluded.fetched_with, raw_sha256 = excluded.raw_sha256,
       rendered_sha256 = excluded.rendered_sha256, content_sha256 = excluded.content_sha256,
       next_urls = excluded.next_urls, change = excluded.change, problems = excluded.problems,
       fetched_at = now()`,
    [
      runId,
      ncesId,
      page.url,
      page.finalUrl,
      page.status,
      page.fetchedWith,
      rawHash,
      renderedHash,
      contentHash,
      page.nextUrls,
      ok,
      page.problems,
    ],
  );
}
