import type pg from "pg";

/**
 * The delay between requests is kept in memory, so two processes fetching at once would not
 * respect it. Anything that fetches takes this lock first. Postgres releases it when the
 * connection closes, so a killed process leaves nothing to clean up.
 */
export async function takeNetworkLock(client: pg.Client): Promise<void> {
  const result = await client.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_lock(hashtext('network:' || current_schema())) AS locked",
  );
  if (!result.rows[0]?.locked) {
    throw new Error("Another discover or crawl worker is using this database. Run one at a time.");
  }
}
