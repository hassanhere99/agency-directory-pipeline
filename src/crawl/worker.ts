import pg from "pg";
import { PgBoss, type Queue } from "pg-boss";
import type { PoliteHttpClient } from "../discovery/polite-client.ts";
import { takeNetworkLock } from "../network-lock.ts";
import type { Renderer } from "./browser.ts";
import { crawlSource, type FetchMode, PermanentFailure, type SavedPage } from "./crawl-source.ts";
import { CRAWL_QUEUE, type CrawlJob, type EnqueueOptions, enqueueRun, savePage } from "./runs.ts";

export const RECRAWL_QUEUE = "recrawl-state";

type QueueSettings = Omit<Queue, "name">;

/** Settings of the crawl queue. They are fixed when the queue is first created. */
const QUEUE_SETTINGS: QueueSettings = {
  // One unfinished job per district (the singletonKey).
  policy: "exclusive",
  // Three retries, waiting about 1, 2 and 4 minutes or up to twice that.
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  // A worker that stops sending heartbeats has died, and its job is retried.
  heartbeatSeconds: 30,
  expireInSeconds: 2 * 60 * 60,
  // Keep finished jobs, so "crawl status" can still say why one failed.
  deleteAfterSeconds: 0,
};

export type Connection = { connectionString: string; options?: string };

export type QueueOptions = {
  /** For tests, which cannot wait minutes. */
  settings?: QueueSettings;
  /** How often the queue looks for jobs whose worker died. */
  superviseSeconds?: number;
};

/** The queue lives in its own schema, named after the one our tables are in. */
export async function queueSchema(client: pg.Client): Promise<string> {
  const result = await client.query<{ name: string }>("SELECT current_schema() AS name");
  return `pgboss_${result.rows[0]?.name}`;
}

/** Starts pg-boss, which creates its schema and tables if needed, and our two queues. */
export async function startQueue(
  connection: Connection,
  schema: string,
  options: QueueOptions & { work?: boolean; schedule?: boolean } = {},
): Promise<PgBoss> {
  const superviseSeconds = options.superviseSeconds ?? 10;
  const boss = new PgBoss({
    // Every query of pg-boss names its schema, so it needs no session options.
    connectionString: connection.connectionString,
    schema,
    supervise: options.work ?? false,
    schedule: options.schedule ?? false,
    superviseIntervalSeconds: superviseSeconds,
    monitorIntervalSeconds: superviseSeconds,
  });
  boss.on("error", (error) => console.error(`job queue: ${error.message}`));
  await boss.start();
  await boss.createQueue(CRAWL_QUEUE, { ...QUEUE_SETTINGS, ...options.settings });
  await boss.createQueue(RECRAWL_QUEUE);
  return boss;
}

export type WorkerOptions = QueueOptions & {
  connection: Connection;
  http: PoliteHttpClient;
  renderer: Renderer;
  dataDir: string;
  /** Aborting stops the worker. The district in progress goes back to the queue. */
  signal: AbortSignal;
  /** Return once nothing is queued, running or waiting to be retried. */
  untilEmpty?: boolean;
  log?: (line: string) => void;
};

/** Crawls queued districts one at a time until told to stop. */
export async function runWorker(options: WorkerOptions): Promise<void> {
  const { connection, signal, log = () => {} } = options;
  // Three connections: one holds the lock, one crawls, and one makes scheduled runs, which
  // use a transaction.
  const lock = new pg.Client(connection);
  const client = new pg.Client(connection);
  const scheduler = new pg.Client(connection);
  await lock.connect();
  // Losing this connection loses the lock, so stop rather than run beside another worker.
  lock.on("error", (error) => {
    console.error(`database connection lost: ${error.message}`);
    process.exit(1);
  });
  let boss: PgBoss | undefined;
  try {
    await takeNetworkLock(lock);
    await client.connect();
    await scheduler.connect();
    const schema = await queueSchema(lock);
    // Draining must end, so it does not also start scheduled runs.
    const schedule = !options.untilEmpty;
    boss = await startQueue(connection, schema, { ...options, work: true, schedule });
    const queue = boss;

    await queue.work<CrawlJob>(CRAWL_QUEUE, { pollingIntervalSeconds: 1 }, async ([job]) => {
      if (!job) return;
      await crawlJob(client, options, job.data, AbortSignal.any([signal, job.signal]));
    });
    if (schedule) {
      await queue.work<EnqueueOptions>(RECRAWL_QUEUE, async ([job]) => {
        if (!job) return;
        const report = await enqueueRun(scheduler, queue, job.data);
        log(`scheduled run ${report.runId} for ${job.data.state}: ${report.queued} queued`);
      });
    }

    while (!signal.aborted) {
      if (options.untilEmpty && (await unfinished(lock, schema)) === 0) break;
      await pause(500, signal);
    }
  } finally {
    await boss?.stop({ timeout: 30_000 });
    await options.renderer.close();
    await scheduler.end();
    await client.end();
    await lock.end();
  }
}

async function crawlJob(
  client: pg.Client,
  options: WorkerOptions,
  job: CrawlJob,
  signal: AbortSignal,
): Promise<void> {
  const { runId, ncesId } = job;
  const found = await client.query<{
    outcome: string;
    url: string;
    fetch_mode: FetchMode | null;
    max_pages: number;
    max_requests: number;
  }>(
    `SELECT d.outcome, d.url, d.fetch_mode, r.max_pages, r.max_requests
     FROM crawl_districts d JOIN crawl_runs r ON r.id = d.run_id
     WHERE d.run_id = $1 AND d.nces_id = $2`,
    [runId, ncesId],
  );
  const district = found.rows[0];
  // Already recorded: the last worker died between saving the result and closing the job.
  if (district?.outcome !== "pending") return;

  const saved = await client.query<SavedPage>(
    `SELECT url, final_url AS "finalUrl", next_urls AS "nextUrls", fetched_with AS "fetchedWith",
            problems
     FROM page_fetches WHERE run_id = $1 AND nces_id = $2 AND status BETWEEN 200 AND 299`,
    [runId, ncesId],
  );
  const finish = (outcome: "done" | "failed", reason: string | null, truncated = false) =>
    client.query(
      `UPDATE crawl_districts SET outcome = $3, reason = $4, truncated = $5, finished_at = now()
       WHERE run_id = $1 AND nces_id = $2`,
      [runId, ncesId, outcome, reason, truncated],
    );

  try {
    const result = await crawlSource(
      { http: options.http, renderer: options.renderer, signal },
      {
        url: district.url,
        mode: district.fetch_mode,
        maxPages: district.max_pages,
        maxRequests: district.max_requests,
      },
      saved.rows,
      (page) => savePage(client, options.dataDir, job, page),
    );
    await finish("done", result.notes, result.truncated);
    const truncated = result.truncated ? ", truncated" : "";
    options.log?.(`${ncesId}  done${truncated}${result.notes ? `  ${result.notes}` : ""}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof PermanentFailure) {
      await finish("failed", reason);
      options.log?.(`${ncesId}  failed  ${reason}`);
      return;
    }
    options.log?.(`${ncesId}  attempt failed  ${reason}`);
    // The queue stores the message, retries later, and marks the job failed at the end.
    throw error;
  }
}

async function unfinished(client: pg.Client, schema: string): Promise<number> {
  const result = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${schema}.job
     WHERE name = ANY($1) AND state IN ('created', 'retry', 'active')`,
    [[CRAWL_QUEUE, RECRAWL_QUEUE]],
  );
  return result.rows[0]?.count ?? 0;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish);
  });
}
