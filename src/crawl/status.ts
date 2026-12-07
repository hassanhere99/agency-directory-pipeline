import type pg from "pg";

export type DistrictState =
  | "queued"
  | "running"
  | "retrying"
  | "done"
  | "failed"
  | "no_source"
  | "not_operating"
  | "already_queued"
  | "lost";

export type RunStatus = {
  runId: number;
  createdAt: Date;
  districts: {
    ncesId: string;
    name: string;
    state: DistrictState;
    reason: string | null;
    truncated: boolean;
  }[];
  pages: { new: number; changed: number; unchanged: number };
  changed: { ncesId: string; url: string }[];
  /** Pages the previous crawl of a district had and this complete one did not. */
  gone: { ncesId: string; url: string }[];
};

/** The latest run, for one state or any. Null when nothing has been enqueued. */
export async function runStatus(
  client: pg.Client,
  queueSchema: string,
  state?: string,
): Promise<RunStatus | null> {
  const runs = await client.query<{ id: number; created_at: Date }>(
    `SELECT id, created_at FROM crawl_runs
     WHERE $1::text IS NULL OR state = $1 ORDER BY id DESC LIMIT 1`,
    [state ?? null],
  );
  const run = runs.rows[0];
  if (!run) return null;

  // A pending district is wherever its job is. That also covers a job whose last worker
  // died: the queue fails it, and no code of ours ran to record that.
  const districts = await client.query<RunStatus["districts"][number]>(
    `SELECT d.nces_id AS "ncesId", a.name, d.truncated,
            CASE WHEN d.outcome <> 'pending' THEN d.outcome
                 WHEN j.state = 'created' THEN 'queued'
                 WHEN j.state = 'active' THEN 'running'
                 WHEN j.state = 'retry' THEN 'retrying'
                 WHEN j.state = 'failed' THEN 'failed'
                 ELSE 'lost' END AS state,
            COALESCE(d.reason, j.output->>'message', j.output->'value'->>'message') AS reason
     FROM crawl_districts d
     JOIN agencies a USING (nces_id)
     LEFT JOIN ${queueSchema}.job j ON j.id = d.job_id
     WHERE d.run_id = $1
     ORDER BY d.nces_id`,
    [run.id],
  );
  const counts = await client.query<{ change: keyof RunStatus["pages"]; count: number }>(
    `SELECT change, count(*)::int AS count FROM page_fetches
     WHERE run_id = $1 AND change IS NOT NULL GROUP BY change`,
    [run.id],
  );
  const changed = await client.query<{ ncesId: string; url: string }>(
    `SELECT nces_id AS "ncesId", url FROM page_fetches
     WHERE run_id = $1 AND change = 'changed' ORDER BY nces_id, url`,
    [run.id],
  );
  const gone = await client.query<{ ncesId: string; url: string }>(
    `SELECT p.nces_id AS "ncesId", p.url
     FROM crawl_districts d
     CROSS JOIN LATERAL (
       SELECT run_id FROM crawl_districts
       WHERE nces_id = d.nces_id AND outcome = 'done' AND run_id < d.run_id
       ORDER BY run_id DESC LIMIT 1
     ) before
     JOIN page_fetches p ON p.run_id = before.run_id AND p.nces_id = d.nces_id
     WHERE d.run_id = $1 AND d.outcome = 'done' AND NOT d.truncated AND d.reason IS NULL
       AND NOT EXISTS (SELECT 1 FROM page_fetches n
                       WHERE n.run_id = d.run_id AND n.nces_id = d.nces_id AND n.url = p.url)
     ORDER BY p.nces_id, p.url`,
    [run.id],
  );

  const pages = { new: 0, changed: 0, unchanged: 0 };
  for (const row of counts.rows) pages[row.change] = row.count;
  return {
    runId: run.id,
    createdAt: run.created_at,
    districts: districts.rows,
    pages,
    changed: changed.rows,
    gone: gone.rows,
  };
}
