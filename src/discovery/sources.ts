import type pg from "pg";
import type { Candidate, SiteResult } from "./discover-site.ts";

/** Replaces the outcome. Candidates are replaced only if the home page was read this time. */
export async function saveResult(
  client: pg.Client,
  ncesId: string,
  result: SiteResult,
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO discovery_outcomes (nces_id, outcome, message, home_url, requests)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (nces_id) DO UPDATE
       SET outcome = $2, message = $3, home_url = $4, requests = $5, checked_at = now()`,
      [ncesId, result.outcome, result.message, result.homeUrl, result.requests],
    );
    // A site that is down today must not erase what was found last week.
    if (result.homeUrl !== null) {
      await client.query("DELETE FROM source_candidates WHERE nces_id = $1", [ncesId]);
      for (const [index, candidate] of result.candidates.entries()) {
        await client.query(
          `INSERT INTO source_candidates (nces_id, rank, url, score, reasons, external_host)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            ncesId,
            index + 1,
            candidate.url,
            candidate.score,
            candidate.reasons,
            candidate.externalHost,
          ],
        );
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function confirmSource(client: pg.Client, ncesId: string, url: string): Promise<void> {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") {
    throw new Error(`Not an http or https URL: ${url}`);
  }
  const result = await client.query(
    `INSERT INTO source_confirmations (nces_id, url)
     SELECT nces_id, $2 FROM agencies WHERE nces_id = $1
     ON CONFLICT (nces_id) DO UPDATE SET url = $2, confirmed_at = now()`,
    [ncesId, parsed.href],
  );
  if (result.rowCount === 0) throw new Error(`No agency with NCES id ${ncesId}`);
}

/** Overrides how a district's directory is fetched. Null goes back to deciding per page. */
export async function setFetchMode(
  client: pg.Client,
  ncesId: string,
  mode: "static" | "browser" | null,
): Promise<void> {
  const agency = await client.query("SELECT 1 FROM agencies WHERE nces_id = $1", [ncesId]);
  if (agency.rowCount === 0) throw new Error(`No agency with NCES id ${ncesId}`);
  if (mode === null) {
    await client.query("DELETE FROM source_fetch_modes WHERE nces_id = $1", [ncesId]);
  } else {
    await client.query(
      `INSERT INTO source_fetch_modes (nces_id, mode) VALUES ($1, $2)
       ON CONFLICT (nces_id) DO UPDATE SET mode = $2`,
      [ncesId, mode],
    );
  }
}

export type Source = {
  nces_id: string;
  name: string;
  /** SY_STATUS_TEXT from the agency file. */
  status: string | null;
  outcome: SiteResult["outcome"] | null;
  message: string | null;
  confirmed_url: string | null;
  candidates: Candidate[];
};

/** Every agency, including those discovery has not run for. */
export async function listSources(client: pg.Client, state?: string): Promise<Source[]> {
  const result = await client.query<Source>(
    `SELECT a.nces_id, a.name, a.status, o.outcome, o.message, c.url AS confirmed_url,
            COALESCE(
              (SELECT json_agg(json_build_object(
                        'url', s.url, 'score', s.score, 'reasons', s.reasons,
                        'externalHost', s.external_host) ORDER BY s.rank)
               FROM source_candidates s WHERE s.nces_id = a.nces_id),
              '[]') AS candidates
     FROM agencies a
     LEFT JOIN discovery_outcomes o USING (nces_id)
     LEFT JOIN source_confirmations c USING (nces_id)
     WHERE $1::text IS NULL OR a.state = $1
     ORDER BY a.nces_id`,
    [state ?? null],
  );
  return result.rows;
}
