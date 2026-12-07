import { parseArgs } from "node:util";
import pg from "pg";
import { type ImportReport, importAgencies } from "./agencies/import.ts";
import { ENCODINGS } from "./agencies/read-csv.ts";
import { migrate } from "./db/migrate.ts";

const USAGE = `Usage:
  pnpm cli migrate
  pnpm cli agencies import --state XX [--encoding windows-1252] <file.csv>`;

async function main(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      state: { type: "string" },
      encoding: { type: "string", default: "utf-8" },
    },
  });
  const [command, subcommand, file] = positionals;

  if (command === "migrate" && positionals.length === 1) {
    await withClient(async (client) => {
      const applied = await migrate(client);
      console.log(applied.length > 0 ? `Applied: ${applied.join(", ")}` : "Nothing to apply.");
    });
    return;
  }

  if (command === "agencies" && subcommand === "import" && file && positionals.length === 3) {
    const state = values.state?.toUpperCase();
    if (!state || !/^[A-Z]{2}$/.test(state)) throw new Error(`--state XX is required.\n${USAGE}`);
    const encoding = ENCODINGS.find((name) => name === values.encoding);
    if (!encoding) throw new Error(`--encoding must be one of: ${ENCODINGS.join(", ")}`);

    await withClient(async (client) => {
      printReport(await importAgencies(client, { path: file, state, encoding }), state);
    });
    return;
  }

  throw new Error(USAGE);
}

async function withClient(run: (client: pg.Client) => Promise<void>): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set. See .env.example.");
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await run(client);
  } finally {
    await client.end();
  }
}

function printReport(report: ImportReport, state: string): void {
  for (const { line, reason } of report.rejected) console.error(`line ${line}: ${reason}`);
  console.log(`rows read:          ${report.rowsRead}`);
  console.log(`inserted:           ${report.inserted}`);
  console.log(`updated:            ${report.updated}`);
  console.log(`unchanged:          ${report.unchanged}`);
  console.log(`not in ${state}:          ${report.otherState}`);
  console.log(`rejected:           ${report.rejected.length}`);
  console.log(`unusable websites:  ${report.unusableWebsites} (rows imported without a URL)`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
