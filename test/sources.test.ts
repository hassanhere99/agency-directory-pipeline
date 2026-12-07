import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.ts";
import { discoverState } from "../src/discovery/discover-state.ts";
import { evaluate } from "../src/discovery/eval.ts";
import { confirmSource, listSources } from "../src/discovery/sources.ts";
import { connectTestSchema } from "./db.ts";
import { page, startSites } from "./site.ts";

let db: Awaited<ReturnType<typeof connectTestSchema>>;
let sites: Awaited<ReturnType<typeof startSites>>;
let dir: string;

beforeAll(async () => {
  db = await connectTestSchema();
  await migrate(db.client);
  sites = await startSites();
  dir = await mkdtemp(join(tmpdir(), "labels-test-"));
});
afterAll(async () => {
  await db?.drop();
  await sites?.close();
  if (dir) await rm(dir, { recursive: true });
});
beforeEach(async () => {
  await db.client.query("TRUNCATE agencies CASCADE");
  sites.routes.clear();
  sites.requests.length = 0;
  sites.routes.set(
    "one.test/",
    page("One", [
      ["/staff-directory", "Staff Directory"],
      ["/staff", "Staff"],
    ]),
  );
  sites.routes.set("one.test/staff-directory", page("Directory"));
  sites.routes.set("one.test/staff", page("Staff"));
  await addAgency("0699901", sites.at("one.test/"));
  await addAgency("0699902", null);
  await addAgency("0699903", sites.at("gone.test/"));
});

async function addAgency(id: string, website: string | null, status: string | null = null) {
  await db.client.query(
    "INSERT INTO agencies (nces_id, name, state, website_url, status) VALUES ($1, $2, 'CA', $3, $4)",
    [id, `Example ${id}`, website, status],
  );
}

// A new client each time, as each CLI run has.
async function run(options: { limit?: number; includeClosed?: boolean } = {}) {
  const client = sites.client();
  const checked: string[] = [];
  let skipped = 0;
  await discoverState(db.client, client, {
    state: "CA",
    ...options,
    onSelected: (counts) => {
      skipped = counts.skipped;
    },
    onResult: (ncesId) => checked.push(ncesId),
  });
  await client.close();
  return Object.assign(checked, { skipped });
}

const sources = () => listSources(db.client, "CA");

it("records an outcome for every district", async () => {
  expect(await sources()).toMatchObject([{ outcome: null }, { outcome: null }, { outcome: null }]);

  await run();

  expect(await sources()).toMatchObject([
    { nces_id: "0699901", outcome: "found" },
    { nces_id: "0699902", outcome: "error", message: "no usable website URL in the agency file" },
    { nces_id: "0699903", outcome: "error", message: "the home page returned HTTP 404" },
  ]);
});

it("takes unchecked districts first, then the oldest", async () => {
  expect([...(await run({ limit: 2 }))]).toEqual(["0699901", "0699902"]);
  expect([...(await run({ limit: 2 }))]).toEqual(["0699903", "0699901"]);
});

it("skips districts that are not operating, counts them and still lists them", async () => {
  await addAgency("0699911", sites.at("closed.test/"), "Closed");
  await addAgency("0699912", sites.at("inactive.test/"), "Inactive");
  await addAgency("0699913", sites.at("future.test/"), "FUTURE");
  // These count as operating, as do the three agencies with no status.
  await addAgency("0699914", null, "Open");
  await addAgency("0699915", null, "Changed Boundary/Agency");
  await addAgency("0699916", null, "A value we have never seen");
  await addAgency("0699917", null, "");

  const checked = await run();

  expect([...checked]).toEqual(
    ["01", "02", "03", "14", "15", "16", "17"].map((end) => `06999${end}`),
  );
  expect(checked.skipped).toBe(3);
  expect(sites.paths().filter((path) => /^(closed|inactive|future)\.test/.test(path))).toEqual([]);
  expect((await sources()).filter((source) => source.outcome === null)).toMatchObject([
    { nces_id: "0699911", status: "Closed" },
    { nces_id: "0699912", status: "Inactive" },
    { nces_id: "0699913", status: "FUTURE" },
  ]);
  // The count covers the state, not just the districts a limit selects.
  expect((await run({ limit: 1 })).skipped).toBe(3);
});

it("checks them too when asked", async () => {
  await addAgency("0699911", sites.at("closed.test/"), "Closed");

  const checked = await run({ includeClosed: true });

  expect(checked).toContain("0699911");
  expect(checked.skipped).toBe(0);
  expect(sites.paths()).toContain("closed.test/robots.txt");
});

it("gives the same rows when run again", async () => {
  await run();
  const before = await sources();
  sites.requests.length = 0;

  await run();

  expect(await sources()).toEqual(before);
  expect(sites.paths()).toContain("one.test/staff-directory");
});

it("keeps candidates when the site cannot be read, and replaces them when it can", async () => {
  await run();

  sites.routes.set("one.test/", { status: 500 });
  await run();
  expect((await sources())[0]).toMatchObject({ outcome: "error" });
  expect((await sources())[0]?.candidates).toHaveLength(2);

  sites.routes.set("one.test/", page("One"));
  await run();
  expect((await sources())[0]).toMatchObject({ outcome: "nothing_found", candidates: [] });
});

it("never changes a confirmed URL", async () => {
  await run();
  await confirmSource(db.client, "0699901", "https://one.test/chosen-by-hand");

  await run();

  expect((await sources())[0]?.confirmed_url).toBe("https://one.test/chosen-by-hand");
});

it("refuses to confirm an unknown district or a non web URL", async () => {
  await expect(confirmSource(db.client, "0000000", "https://one.test/")).rejects.toThrow(
    "No agency",
  );
  await expect(confirmSource(db.client, "0699901", "mailto:a@example.org")).rejects.toThrow(
    "Not an http",
  );
});

it("scores the ranking against labels", async () => {
  await run();
  await addAgency("0699904", null);
  const labels = join(dir, "labels.csv");
  // Confirming must not turn a miss into a hit.
  await confirmSource(db.client, "0699903", sites.at("gone.test/staff"));
  await writeFile(
    labels,
    [
      "nces_id,expected_url",
      `0699901,${sites.at("one.test/staff/").replace("http:", "https:")}`,
      `0699903,${sites.at("gone.test/staff")}`,
      "0699904,http://four.test/staff",
      "0000000,http://x.test/",
      "0699902,not a url",
      `0699901,${sites.at("one.test/staff")}`,
    ].join("\n"),
  );

  const report = await evaluate(db.client, labels);

  expect(report).toMatchObject({ labelled: 3, hitAt1: 0, hitAt3: 1, notFound: 2 });
  expect(report.misses.map((miss) => miss.detail)).toEqual([
    `ranked 2, first was ${sites.at("one.test/staff-directory")}`,
    "not among 0 candidates, outcome: error",
    "not among 0 candidates, outcome: discovery not run",
  ]);
  expect(report.invalid.map((row) => row.line)).toEqual([5, 6, 7]);
});

it("counts a first place match as hit at 1, and rejects a file without the header", async () => {
  await run();
  const labels = join(dir, "first.csv");
  await writeFile(
    labels,
    `nces_id,expected_url\n0699901,${sites.at("one.test/staff-directory")}\n`,
  );

  expect(await evaluate(db.client, labels)).toMatchObject({ hitAt1: 1, hitAt3: 1, misses: [] });

  await writeFile(labels, "id,url\n");
  await expect(evaluate(db.client, labels)).rejects.toThrow("nces_id,expected_url");
});
