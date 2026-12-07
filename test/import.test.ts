import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { importAgencies } from "../src/agencies/import.ts";
import { migrate } from "../src/db/migrate.ts";
import { connectTestSchema } from "./db.ts";

const fixture = fileURLToPath(new URL("fixtures/ccd_sample.csv", import.meta.url));
const header = "SCHOOL_YEAR,ST,LEA_NAME,LEAID,PHONE,WEBSITE,SY_STATUS_TEXT,LEA_TYPE_TEXT";
const row = (id: string, name: string) => `2099-2100,CA,${name},${id},,,Open,Regular`;

let db: Awaited<ReturnType<typeof connectTestSchema>>;
let dir: string;

beforeAll(async () => {
  db = await connectTestSchema();
  await migrate(db.client);
  dir = await mkdtemp(join(tmpdir(), "ccd-test-"));
});
afterAll(async () => {
  await db?.drop();
  if (dir) await rm(dir, { recursive: true });
});
beforeEach(async () => {
  await db.client.query("TRUNCATE agencies CASCADE");
});

async function writeTemp(name: string, content: string | Buffer): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

async function agencies() {
  const result = await db.client.query("SELECT * FROM agencies ORDER BY nces_id");
  return result.rows;
}

const run = (path: string, state = "CA") => importAgencies(db.client, { path, state });

describe("importAgencies", () => {
  it("accounts for every row and says why rows were rejected", async () => {
    const report = await run(fixture);

    expect(report).toEqual({
      rowsRead: 10,
      inserted: 4,
      updated: 0,
      unchanged: 0,
      otherState: 1,
      unusableWebsites: 1,
      rejected: [
        { line: 6, reason: "NCES id is not 7 digits" },
        { line: 7, reason: "name is empty" },
        { line: 8, reason: "NCES id appears earlier in the file" },
        { line: 9, reason: "expected 8 fields, found 4" },
        { line: 10, reason: "state is not a two letter code" },
      ],
    });
  });

  it("keeps leading zeros and stores both forms of the website", async () => {
    await run(fixture);

    expect(await agencies()).toMatchObject([
      {
        nces_id: "0699901",
        name: "Example Valley Unified",
        website_url: "http://www.valley.example.org/",
        website_raw: "www.valley.example.org",
      },
      { nces_id: "0699902", name: "Sample Hills, Joint Elementary" },
      { nces_id: "0699903", website_url: null, website_raw: "N/A", status: "Closed" },
      { nces_id: "0699904", website_url: null, website_raw: null },
    ]);
  });

  it("does not duplicate or touch rows on a second run", async () => {
    await run(fixture);
    const before = await agencies();

    const report = await run(fixture);

    expect(report).toMatchObject({ inserted: 0, updated: 0, unchanged: 4 });
    expect(await agencies()).toEqual(before);
  });

  it("updates a row whose values changed", async () => {
    await run(fixture);
    const changed = (await readFile(fixture, "utf8")).replace("Invented Creek High", "New Name");

    const report = await run(await writeTemp("changed.csv", changed));

    expect(report).toMatchObject({ inserted: 0, updated: 1, unchanged: 3 });
    expect((await agencies())[3]).toMatchObject({ name: "New Name" });
  });

  it("reads a file with a byte order mark and CRLF line endings", async () => {
    const path = await writeTemp("bom.csv", `﻿${header}\r\n${row("0699901", "Bom")}\r\n`);

    expect(await run(path)).toMatchObject({ rowsRead: 1, inserted: 1 });
  });

  it("refuses a non UTF-8 file unless the encoding is given", async () => {
    const text = `${header}\n${row("0699901", "Peña Example")}\n`;
    const path = await writeTemp("latin.csv", Buffer.from(text, "latin1"));

    await expect(run(path)).rejects.toThrow("is not valid utf-8");
    expect(await agencies()).toEqual([]);

    await importAgencies(db.client, { path, state: "CA", encoding: "windows-1252" });
    expect(await agencies()).toMatchObject([{ name: "Peña Example" }]);
  });

  it("names the missing columns", async () => {
    const path = await writeTemp("wrong.csv", "LEAID,LEA_NAME\n0699901,Wrong File\n");

    await expect(run(path)).rejects.toThrow(
      "Missing columns: ST, WEBSITE, SY_STATUS_TEXT, LEA_TYPE_TEXT, SCHOOL_YEAR",
    );
  });

  it("saves nothing when the file breaks part way through", async () => {
    const broken = `${header}\n${row("0699901", "Good")}\n2099-2100,CA,"Unclosed quote,0699902\n`;

    await expect(run(await writeTemp("broken.csv", broken))).rejects.toThrow("Quote");
    expect(await agencies()).toEqual([]);
  });

  it("fails on an empty file or a missing file", async () => {
    await expect(run(await writeTemp("empty.csv", ""))).rejects.toThrow("The file is empty");
    await expect(run(join(dir, "absent.csv"))).rejects.toThrow("ENOENT");
  });
});
