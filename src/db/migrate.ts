import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";

const migrationsDir = new URL("../../migrations/", import.meta.url);

/** Applies every migration not yet recorded, in filename order. Returns the names applied. */
export async function migrate(client: pg.Client): Promise<string[]> {
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  const applied: string[] = [];

  // One transaction: either every pending migration applies or none does.
  await client.query("BEGIN");
  try {
    // Stops two runners applying the same file. Released at COMMIT or ROLLBACK.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('schema_migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const done = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const doneNames = new Set(done.rows.map((row) => row.name));

    for (const name of files) {
      if (doneNames.has(name)) continue;
      await client.query(await readFile(new URL(name, migrationsDir), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      applied.push(name);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return applied;
}
