import pg from "pg";

/**
 * Connects to the real Postgres at DATABASE_URL, inside a new empty schema.
 * Tests never touch the tables you use from the CLI.
 */
export async function connectTestSchema() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set. See .env.example.");
  const schema = `test_${process.pid}_${Date.now()}`;
  const client = new pg.Client({ connectionString, options: `-c search_path=${schema}` });
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);

  return {
    client,
    async drop() {
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
      await client.end();
    },
  };
}
