import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { enqueueRun } from "../src/crawl/runs.ts";
import { runStatus } from "../src/crawl/status.ts";
import { queueSchema, startQueue } from "../src/crawl/worker.ts";
import { migrate } from "../src/db/migrate.ts";
import { confirmSource } from "../src/discovery/sources.ts";
import { connectTestSchema } from "./db.ts";
import { page, startSites } from "./site.ts";

let db: Awaited<ReturnType<typeof connectTestSchema>>;
let sites: Awaited<ReturnType<typeof startSites>>;
let dataDir: string;
let child: ChildProcess | undefined;

beforeAll(async () => {
  db = await connectTestSchema();
  await migrate(db.client);
  sites = await startSites();
  dataDir = await mkdtemp(join(tmpdir(), "kill-"));
});
afterAll(async () => {
  child?.kill("SIGKILL");
  await db?.drop();
  await sites?.close();
  if (dataDir) await rm(dataDir, { recursive: true });
});

function startWorker() {
  const worker = spawn(process.execPath, ["test/kill-worker.ts"], {
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      ...process.env,
      SEARCH_PATH: db.connection.options.split("=")[1],
      DATA_DIR: dataDir,
    },
  });
  child = worker;
  return worker;
}

const pages = () => sites.paths().filter((path) => !path.endsWith("robots.txt"));

it("resumes after SIGKILL without fetching saved pages again", async () => {
  const links: [string, string][] = [2, 3, 4].map((n) => [`/staff?page=${n}`, `${n}`]);
  sites.routes.set("one.test/staff", page("Staff", links));
  for (const n of [2, 4]) sites.routes.set(`one.test/staff?page=${n}`, page(`Staff ${n}`, links));
  // The first worker will hang here, with two pages saved.
  sites.routes.set("one.test/staff?page=3", "no answer");

  await db.client.query(
    "INSERT INTO agencies (nces_id, name, state) VALUES ('0699901', 'Example', 'CA')",
  );
  await confirmSource(db.client, "0699901", sites.at("one.test/staff"));
  const schema = await queueSchema(db.client);
  // The shortest heartbeat pg-boss allows is 10 s. That is how a dead worker is noticed.
  const boss = await startQueue(db.connection, schema, {
    settings: { heartbeatSeconds: 10, retryDelay: 0, retryBackoff: false },
  });
  await enqueueRun(db.client, boss, { state: "CA" });
  await boss.stop();

  const first = startWorker();
  while (!pages().includes("one.test/staff?page=3")) await sleep(50);
  first.kill("SIGKILL");
  expect(await once(first, "exit")).toEqual([null, "SIGKILL"]);

  const saved = await db.client.query("SELECT url FROM page_fetches ORDER BY url");
  expect(saved.rows.map((row) => row.url)).toEqual([
    sites.at("one.test/staff"),
    sites.at("one.test/staff?page=2"),
  ]);
  expect((await runStatus(db.client, schema))?.districts[0]?.state).toBe("running");

  sites.routes.set("one.test/staff?page=3", page("Staff 3", links));
  sites.requests.length = 0;
  expect(await once(startWorker(), "exit")).toEqual([0, null]);

  expect(pages()).toEqual(["one.test/staff?page=3", "one.test/staff?page=4"]);
  expect(await runStatus(db.client, schema)).toMatchObject({
    districts: [{ state: "done" }],
    pages: { new: 4 },
  });
}, 60_000);
