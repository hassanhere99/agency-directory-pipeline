import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { Renderer } from "../src/crawl/browser.ts";
import { type EnqueueOptions, enqueueRun } from "../src/crawl/runs.ts";
import { type RunStatus, runStatus } from "../src/crawl/status.ts";
import { blobPath } from "../src/crawl/store.ts";
import { queueSchema, RECRAWL_QUEUE, runWorker, startQueue } from "../src/crawl/worker.ts";
import { migrate } from "../src/db/migrate.ts";
import { confirmSource, setFetchMode } from "../src/discovery/sources.ts";
import { connectTestSchema } from "./db.ts";
import { page, startSites, text } from "./site.ts";

// Retries at once, where the real settings wait minutes.
const SETTINGS = { retryLimit: 1, retryDelay: 0, retryBackoff: false };

let db: Awaited<ReturnType<typeof connectTestSchema>>;
let sites: Awaited<ReturnType<typeof startSites>>;
let boss: PgBoss;
let schema: string;
let dataDir: string;

beforeAll(async () => {
  db = await connectTestSchema();
  await migrate(db.client);
  sites = await startSites();
  schema = await queueSchema(db.client);
  boss = await startQueue(db.connection, schema, { settings: SETTINGS });
  dataDir = await mkdtemp(join(tmpdir(), "pages-"));
});
afterAll(async () => {
  await boss?.stop();
  await db?.drop();
  await sites?.close();
  if (dataDir) await rm(dataDir, { recursive: true });
});
beforeEach(async () => {
  await db.client.query("TRUNCATE agencies, crawl_runs CASCADE");
  await boss.deleteAllJobs("crawl-district");
  sites.routes.clear();
  sites.requests.length = 0;
});

async function addAgency(id: string, status: string | null = null) {
  await db.client.query(
    "INSERT INTO agencies (nces_id, name, state, status) VALUES ($1, $2, 'CA', $3)",
    [id, `Example ${id}`, status],
  );
}

async function addCandidate(id: string, rank: number, url: string, externalHost?: string) {
  await db.client.query(
    `INSERT INTO source_candidates (nces_id, rank, url, score, reasons, external_host)
     VALUES ($1, $2, $3, 10, '{}', $4)`,
    [id, rank, url, externalHost ?? null],
  );
}

/** A district with a directory of two pages. */
async function district(id: string, host: string) {
  await addAgency(id);
  await addCandidate(id, 1, sites.at(`${host}/staff`));
  sites.routes.set(`${host}/staff`, directory("Pat Example"));
  sites.routes.set(`${host}/staff?page=2`, directory("Sam Example"));
}

function directory(name: string, token = "1") {
  return page(
    "Staff",
    [["/staff?page=2", "2"]],
    `<p>${name}</p><p>Generated 10:0${token}:00</p>
     <input type="hidden" value="csrf-${token}"><script>var t = "${token}"</script>
     <a href="mailto:a@example.org">A</a><a href="mailto:b@example.org">B</a>
     <a href="mailto:c@example.org">C</a>`,
  );
}

const enqueue = (options: Partial<EnqueueOptions> = {}) =>
  enqueueRun(db.client, boss, { state: "CA", ...options });

async function work(onLine: (line: string) => void = () => {}): Promise<string[]> {
  const http = sites.client();
  const lines: string[] = [];
  try {
    await runWorker({
      connection: db.connection,
      http,
      renderer: new Renderer("agency-directory-pipeline/test"),
      dataDir,
      signal: new AbortController().signal,
      untilEmpty: true,
      superviseSeconds: 1,
      log: (line) => {
        lines.push(line);
        onLine(line);
      },
    });
  } finally {
    await http.close();
  }
  return lines;
}

const status = async () => (await runStatus(db.client, schema, "CA")) as RunStatus;
const states = async () =>
  (await status()).districts.map(({ ncesId, state, reason }) => ({ ncesId, state, reason }));

it("picks the confirmed URL, else the best candidate on the district's site", async () => {
  await addAgency("0699901");
  await addCandidate("0699901", 1, sites.at("vendor.test/one"), "vendor.test");
  await addCandidate("0699901", 2, sites.at("one.test/staff"));
  await addCandidate("0699901", 3, sites.at("one.test/other"));
  await addAgency("0699902");
  await addCandidate("0699902", 1, sites.at("two.test/staff"));
  await confirmSource(db.client, "0699902", sites.at("vendor.test/two"));
  await addAgency("0699903");
  await addCandidate("0699903", 1, sites.at("vendor.test/three"), "vendor.test");
  await addAgency("0699904", "Closed");
  await addCandidate("0699904", 1, sites.at("four.test/staff"));

  const report = await enqueue();

  expect(report).toMatchObject({ queued: 2, noSource: ["0699903"], notOperating: 1 });
  sites.routes.set("one.test/staff", page("Staff"));
  sites.routes.set("vendor.test/two", page("Staff"));
  await work();
  expect(sites.paths().filter((path) => !path.endsWith("robots.txt"))).toEqual([
    "one.test/staff",
    "vendor.test/two",
  ]);
  expect(await states()).toMatchObject([
    { state: "done" },
    { state: "done" },
    { state: "no_source", reason: "no confirmed URL and no candidate on the district's own site" },
    { state: "not_operating", reason: "Closed" },
  ]);
});

it("takes only confirmed URLs when asked", async () => {
  await district("0699901", "one.test");

  const report = await enqueue({ confirmedOnly: true });

  expect(report).toMatchObject({ queued: 0, noSource: ["0699901"] });
});

it("applies a limit to districts with a URL, taking turns, and lists all the others", async () => {
  await addAgency("0699900");
  await district("0699901", "one.test");
  await district("0699902", "two.test");

  expect(await enqueue({ limit: 1 })).toMatchObject({ queued: 1, noSource: ["0699900"] });
  await work();
  expect(await enqueue({ limit: 1 })).toMatchObject({ queued: 1, noSource: ["0699900"] });
  await work();

  const crawled = await db.client.query("SELECT DISTINCT nces_id FROM page_fetches ORDER BY 1");
  expect(crawled.rows.map((row) => row.nces_id)).toEqual(["0699901", "0699902"]);
});

it("does not queue a district that is still waiting from an earlier run", async () => {
  await district("0699901", "one.test");
  await enqueue();

  const second = await enqueue();

  expect(second).toMatchObject({ queued: 0, alreadyQueued: ["0699901"] });
});

it("stores each page and tells a changed page from one that only looks different", async () => {
  await district("0699901", "one.test");
  await enqueue();
  await work();
  expect(await status()).toMatchObject({ pages: { new: 2, changed: 0, unchanged: 0 } });

  // New token and timestamp on page 1, same people. A new person on page 2.
  sites.routes.set("one.test/staff", directory("Pat Example", "2"));
  sites.routes.set("one.test/staff?page=2", directory("Alex Example"));
  await enqueue();
  await work();

  expect(await status()).toMatchObject({
    pages: { new: 0, changed: 1, unchanged: 1 },
    changed: [{ ncesId: "0699901", url: sites.at("one.test/staff?page=2") }],
    gone: [],
  });
  const versions = await db.client.query(
    `SELECT raw_sha256, content_sha256, status, fetched_with, change FROM page_fetches
     WHERE url = $1 ORDER BY run_id`,
    [sites.at("one.test/staff")],
  );
  const [before, after] = versions.rows;
  expect(after).toMatchObject({ status: 200, fetched_with: "static", change: "unchanged" });
  expect(after.raw_sha256).not.toBe(before.raw_sha256);
  expect(after.content_sha256).toBe(before.content_sha256);
  expect((await readFile(blobPath(dataDir, before.raw_sha256))).toString()).toContain("csrf-1");

  sites.routes.set("one.test/staff", page("Staff", [], "<p>Pat Example</p>"));
  await enqueue();
  await work();
  expect((await status()).gone).toEqual([
    { ncesId: "0699901", url: sites.at("one.test/staff?page=2") },
  ]);
});

it("remembers what the browser was refused when a crawl is resumed", async () => {
  await addAgency("0699901");
  await addCandidate("0699901", 1, sites.at("one.test/staff"));
  // Page 2 is linked in the HTML, page 3 only by what a script fetches.
  sites.routes.set("one.test/staff", {
    body: `<body><a href="/staff?page=2">2</a><script>
      fetch("/more").then((r) => r.text()).then((href) =>
        document.body.insertAdjacentHTML("beforeend", '<a href="' + href + '">3</a>'));
    </script></body>`,
  });
  sites.routes.set("one.test/more", text("/staff?page=3"));
  sites.routes.set("one.test/staff?page=2", page("Two"));
  sites.routes.set("one.test/staff?page=3", page("Three"));
  await enqueue();
  await work();
  expect((await status()).pages).toMatchObject({ new: 3 });

  // Now the script's request is refused, and the attempt fails after page 1 is saved.
  sites.routes.set("one.test/robots.txt", text("User-agent: *\nDisallow: /more"));
  sites.routes.set("one.test/staff?page=2", { status: 503 });
  await enqueue();
  const lines = await work((line) => {
    if (line.includes("attempt failed")) sites.routes.set("one.test/staff?page=2", page("Two"));
  });

  expect(lines).toHaveLength(2);
  const resumed = await status();
  expect(resumed.districts).toMatchObject([
    { state: "done", reason: "1 x disallowed by robots.txt" },
  ]);
  // Page 3 was not looked for, so it is not reported as gone.
  expect(resumed.gone).toEqual([]);
});

it("records that the page cap cut a district short", async () => {
  await district("0699901", "one.test");
  await enqueue({ maxPages: 1 });

  await work();

  expect((await status()).districts).toMatchObject([{ state: "done", truncated: true }]);
});

it("uses the fetch mode chosen for a source", async () => {
  await district("0699901", "one.test");
  await setFetchMode(db.client, "0699901", "browser");
  await enqueue();

  await work();

  const fetched = await db.client.query("SELECT fetched_with, rendered_sha256 FROM page_fetches");
  expect(fetched.rows).toMatchObject([{ fetched_with: "browser" }, { fetched_with: "browser" }]);
  expect(fetched.rows[0]?.rendered_sha256).toBeTruthy();
});

it("retries a failing district, keeps what it saved, and then shows it as failed", async () => {
  await district("0699901", "one.test");
  sites.routes.set("one.test/staff?page=2", { status: 503 });
  await district("0699902", "two.test");
  sites.routes.set("two.test/robots.txt", text("User-agent: *\nDisallow: /"));
  await enqueue();

  const lines = await work();

  expect(await states()).toEqual([
    {
      ncesId: "0699901",
      state: "failed",
      reason: `${sites.at("one.test/staff?page=2")}: HTTP 503`,
    },
    { ncesId: "0699902", state: "failed", reason: "disallowed by robots.txt" },
  ]);
  // Page 1 was saved by the first attempt, so the second did not ask for it.
  expect(sites.paths().filter((path) => path === "one.test/staff")).toHaveLength(1);
  expect(lines.filter((line) => line.startsWith("0699901  attempt failed"))).toHaveLength(2);
  // robots.txt is a final answer: no second attempt.
  expect(lines.filter((line) => line.startsWith("0699902"))).toHaveLength(1);
});

it("refuses a second worker on the same database", async () => {
  await district("0699901", "one.test");
  sites.routes.set("one.test/staff", "no answer");
  await enqueue();
  const stop = new AbortController();
  const http = sites.client();
  const first = runWorker({
    connection: db.connection,
    http,
    renderer: new Renderer("agency-directory-pipeline/test"),
    dataDir,
    signal: stop.signal,
  });
  while (sites.paths().length < 2) await sleep(50);

  await expect(work()).rejects.toThrow("Run one at a time");

  // Stopping puts the district back in the queue.
  stop.abort(new Error("stopped"));
  sites.server.closeAllConnections();
  await first;
  await http.close();
  expect(await states()).toMatchObject([{ state: "retrying" }]);
});

it("has no schedule until asked, and a scheduled job starts a run", async () => {
  await district("0699901", "one.test");
  expect(await boss.getSchedules(RECRAWL_QUEUE)).toEqual([]);

  // The job the schedule would send, sent by hand rather than waiting for the clock.
  await boss.send(RECRAWL_QUEUE, { state: "CA" });
  const stop = new AbortController();
  const http = sites.client();
  const worker = runWorker({
    connection: db.connection,
    http,
    renderer: new Renderer("agency-directory-pipeline/test"),
    dataDir,
    signal: stop.signal,
  });
  while ((await runStatus(db.client, schema, "CA"))?.districts[0]?.state !== "done") {
    await sleep(100);
  }
  stop.abort();
  await worker;
  await http.close();

  expect((await status()).pages).toMatchObject({ new: 2 });
});
