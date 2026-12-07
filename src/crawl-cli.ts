import pg from "pg";
import type { PgBoss } from "pg-boss";
import { Renderer } from "./crawl/browser.ts";
import { type EnqueueOptions, type EnqueueReport, enqueueRun } from "./crawl/runs.ts";
import { type RunStatus, runStatus } from "./crawl/status.ts";
import {
  type Connection,
  queueSchema,
  RECRAWL_QUEUE,
  runWorker,
  startQueue,
} from "./crawl/worker.ts";
import { PoliteHttpClient, userAgentFor } from "./discovery/polite-client.ts";

type Flags = {
  state: string | undefined;
  enqueue: Omit<EnqueueOptions, "state">;
  untilEmpty: boolean;
  cron: string | undefined;
  off: boolean;
};

/** Runs one "crawl" subcommand. False when the arguments do not make a command. */
export async function crawlCommand(subcommand: string, flags: Flags): Promise<boolean> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set. See .env.example.");
  const connection = { connectionString };
  const { state } = flags;

  if (subcommand === "work") {
    await work(connection, flags.untilEmpty);
  } else if (subcommand === "enqueue" && state) {
    await withQueue(connection, async (client, boss) => {
      printEnqueued(await enqueueRun(client, boss, { ...flags.enqueue, state }));
    });
  } else if (subcommand === "status") {
    await withQueue(connection, async (client) => {
      printStatus(await runStatus(client, await queueSchema(client), state));
    });
  } else if (subcommand === "schedule" && (state || (!flags.cron && !flags.off))) {
    await withQueue(connection, async (_client, boss) => {
      if (state && flags.cron) {
        const data: EnqueueOptions = { ...flags.enqueue, state };
        // "once": a time that passed while no worker ran gives one run at the next start.
        await boss.schedule(RECRAWL_QUEUE, flags.cron, data, { key: state, missed: "once" });
      } else if (state && flags.off) {
        await boss.unschedule(RECRAWL_QUEUE, state);
      }
      const schedules = await boss.getSchedules(RECRAWL_QUEUE);
      if (schedules.length === 0) console.log("No recrawl is scheduled.");
      for (const schedule of schedules) {
        console.log(`${schedule.key}  ${schedule.cron}  ${schedule.timezone}`);
      }
    });
  } else {
    return false;
  }
  return true;
}

async function work(connection: Connection, untilEmpty: boolean): Promise<void> {
  const userAgent = userAgentFor(process.env.CONTACT_EMAIL);
  const http = new PoliteHttpClient({ userAgent });
  const stop = new AbortController();
  const interrupt = () => {
    console.log("Stopping. The district in progress goes back to the queue.");
    stop.abort(new Error("the worker was stopped"));
  };
  const renderer = new Renderer(userAgent);
  if (!renderer.sandbox) console.warn("CRAWL_BROWSER_SANDBOX=off: Chromium runs unsandboxed.");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    await runWorker({
      connection,
      http,
      renderer,
      dataDir: process.env.DATA_DIR || "data/pages",
      signal: stop.signal,
      untilEmpty,
      log: (line) => console.log(line),
    });
  } finally {
    await http.close();
  }
}

async function withQueue(
  connection: Connection,
  run: (client: pg.Client, boss: PgBoss) => Promise<void>,
): Promise<void> {
  const client = new pg.Client(connection);
  await client.connect();
  try {
    const boss = await startQueue(connection, await queueSchema(client));
    try {
      await run(client, boss);
    } finally {
      await boss.stop();
    }
  } finally {
    await client.end();
  }
}

function printEnqueued(report: EnqueueReport): void {
  console.log(`run:             ${report.runId}`);
  console.log(`queued:          ${report.queued}`);
  console.log(`no source:       ${report.noSource.length}  ${report.noSource.join(" ")}`);
  console.log(`already queued:  ${report.alreadyQueued.length}  ${report.alreadyQueued.join(" ")}`);
  console.log(`not operating:   ${report.notOperating}`);
}

function printStatus(status: RunStatus | null): void {
  if (!status) {
    console.log("Nothing has been enqueued.");
    return;
  }
  console.log(`run ${status.runId}, enqueued ${status.createdAt.toISOString()}`);
  const counts = new Map<string, number>();
  for (const { state } of status.districts) counts.set(state, (counts.get(state) ?? 0) + 1);
  for (const [state, count] of counts) console.log(`  ${state}: ${count}`);

  for (const district of status.districts) {
    const { ncesId, name, state, reason, truncated } = district;
    if (state === "not_operating" || (state === "done" && !reason && !truncated)) continue;
    const cut = truncated ? " (truncated)" : "";
    console.log(`${ncesId}  ${name}  [${state}]${cut}${reason ? `  ${reason}` : ""}`);
  }
  const { pages } = status;
  console.log(
    `pages: ${pages.changed} changed, ${pages.unchanged} unchanged, ${pages.new} new, ` +
      `${status.gone.length} gone`,
  );
  for (const { ncesId, url } of status.changed) console.log(`  changed  ${ncesId}  ${url}`);
  for (const { ncesId, url } of status.gone) console.log(`  gone     ${ncesId}  ${url}`);
}
