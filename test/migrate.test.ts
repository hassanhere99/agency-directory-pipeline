import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.ts";
import { connectTestSchema } from "./db.ts";

let db: Awaited<ReturnType<typeof connectTestSchema>>;

beforeAll(async () => {
  db = await connectTestSchema();
});
afterAll(async () => {
  await db?.drop();
});

it("applies each migration once", async () => {
  expect(await migrate(db.client)).toEqual([
    "001_agencies.sql",
    "002_sources.sql",
    "003_crawl.sql",
  ]);
  expect(await migrate(db.client)).toEqual([]);
});
