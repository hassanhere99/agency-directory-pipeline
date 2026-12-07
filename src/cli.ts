import { parseArgs } from "node:util";
import pg from "pg";
import { CCD_NOT_OPERATING_STATUSES } from "./agencies/ccd-columns.ts";
import { type ImportReport, importAgencies } from "./agencies/import.ts";
import { ENCODINGS } from "./agencies/read-csv.ts";
import { crawlCommand } from "./crawl-cli.ts";
import { migrate } from "./db/migrate.ts";
import { DEFAULT_LIMITS, type Limits } from "./discovery/discover-site.ts";
import { discoverState } from "./discovery/discover-state.ts";
import { type EvalReport, evaluate } from "./discovery/eval.ts";
import { PoliteHttpClient, userAgentFor } from "./discovery/polite-client.ts";
import { confirmSource, listSources, type Source, setFetchMode } from "./discovery/sources.ts";
import { takeNetworkLock } from "./network-lock.ts";

const USAGE = `Usage:
  pnpm cli migrate
  pnpm cli agencies import --state XX [--encoding windows-1252] <file.csv>
  pnpm cli discover --state XX [--limit N] [--include-closed] [--max-depth N]
                    [--max-requests N]
  pnpm cli discover eval <labels.csv>
  pnpm cli sources list [--state XX]
  pnpm cli sources confirm <nces_id> <url>
  pnpm cli sources render <nces_id> auto|static|browser
  pnpm cli crawl enqueue --state XX [--limit N] [--confirmed-only] [--include-closed]
                         [--max-pages N] [--max-requests N]
  pnpm cli crawl work [--until-empty]
  pnpm cli crawl status [--state XX]
  pnpm cli crawl schedule --state XX (--cron "0 3 * * 1" [the enqueue flags] | --off)
  pnpm cli crawl schedule`;

async function main(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      state: { type: "string" },
      encoding: { type: "string", default: "utf-8" },
      limit: { type: "string" },
      "include-closed": { type: "boolean", default: false },
      "max-depth": { type: "string" },
      "max-requests": { type: "string" },
      "max-pages": { type: "string" },
      "confirmed-only": { type: "boolean", default: false },
      "until-empty": { type: "boolean", default: false },
      cron: { type: "string" },
      off: { type: "boolean", default: false },
    },
  });
  const [command, subcommand, file, url] = positionals;

  if (command === "migrate" && positionals.length === 1) {
    await withClient(async (client) => {
      const applied = await migrate(client);
      console.log(applied.length > 0 ? `Applied: ${applied.join(", ")}` : "Nothing to apply.");
    });
    return;
  }

  if (command === "agencies" && subcommand === "import" && file && positionals.length === 3) {
    const state = requireState(values.state);
    const encoding = ENCODINGS.find((name) => name === values.encoding);
    if (!encoding) throw new Error(`--encoding must be one of: ${ENCODINGS.join(", ")}`);

    await withClient(async (client) => {
      printReport(await importAgencies(client, { path: file, state, encoding }), state);
    });
    return;
  }

  if (command === "discover" && positionals.length === 1) {
    const state = requireState(values.state);
    const limit = wholeNumber("--limit", values.limit, 1);
    const limits: Limits = {
      maxDepth: wholeNumber("--max-depth", values["max-depth"], 0) ?? DEFAULT_LIMITS.maxDepth,
      maxRequests:
        wholeNumber("--max-requests", values["max-requests"], 2) ?? DEFAULT_LIMITS.maxRequests,
    };
    const http = new PoliteHttpClient({ userAgent: userAgentFor(process.env.CONTACT_EMAIL) });
    await withClient(async (client) => {
      await takeNetworkLock(client);
      await discoverState(client, http, {
        state,
        limits,
        includeClosed: values["include-closed"],
        onSelected: ({ selected, skipped }) => {
          if (skipped > 0) {
            console.log(
              `Skipped ${skipped} closed, inactive or future districts. ` +
                "Use --include-closed to check them.",
            );
          } else if (selected === 0) {
            console.log(`No agencies for ${state}. Import them first.`);
          }
        },
        ...(limit !== undefined && { limit }),
        onResult: (ncesId, result) => {
          const message = result.message ? `  ${result.message}` : "";
          console.log(
            `${ncesId}  ${result.outcome}  ${result.candidates.length} candidates${message}`,
          );
        },
      });
    }).finally(() => http.close());
    return;
  }

  if (command === "discover" && subcommand === "eval" && file && positionals.length === 3) {
    await withClient(async (client) => printEval(await evaluate(client, file)));
    return;
  }

  if (command === "sources" && subcommand === "list" && positionals.length === 2) {
    const state = values.state === undefined ? undefined : requireState(values.state);
    await withClient(async (client) => printSources(await listSources(client, state)));
    return;
  }

  if (
    command === "sources" &&
    subcommand === "confirm" &&
    file &&
    url &&
    positionals.length === 4
  ) {
    const ncesId = file;
    await withClient(async (client) => {
      await confirmSource(client, ncesId, url);
      console.log(`Confirmed ${url} for ${ncesId}.`);
    });
    return;
  }

  if (command === "sources" && subcommand === "render" && file && url && positionals.length === 4) {
    const modes = { auto: null, static: "static", browser: "browser" } as const;
    if (!Object.hasOwn(modes, url)) throw new Error(USAGE);
    await withClient(async (client) => {
      await setFetchMode(client, file, modes[url as keyof typeof modes]);
      console.log(`${file} is now fetched as: ${url}.`);
    });
    return;
  }

  if (command === "crawl" && subcommand && positionals.length === 2) {
    const state = values.state === undefined ? undefined : requireState(values.state);
    const limit = wholeNumber("--limit", values.limit, 1);
    const maxPages = wholeNumber("--max-pages", values["max-pages"], 1);
    const maxRequests = wholeNumber("--max-requests", values["max-requests"], 2);
    const enqueue = {
      ...(limit !== undefined && { limit }),
      ...(maxPages !== undefined && { maxPages }),
      ...(maxRequests !== undefined && { maxRequests }),
      confirmedOnly: values["confirmed-only"],
      includeClosed: values["include-closed"],
    };
    const done = await crawlCommand(subcommand, {
      state,
      enqueue,
      untilEmpty: values["until-empty"],
      cron: values.cron,
      off: values.off,
    });
    if (done) return;
  }

  throw new Error(USAGE);
}

function requireState(value: string | undefined): string {
  const state = value?.toUpperCase();
  if (!state || !/^[A-Z]{2}$/.test(state)) throw new Error(`--state XX is required.\n${USAGE}`);
  return state;
}

function wholeNumber(flag: string, value: string | undefined, min: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min) {
    throw new Error(`${flag} must be a whole number, ${min} or more.`);
  }
  return number;
}

function printSources(sources: Source[]): void {
  for (const source of sources) {
    const notOperating = CCD_NOT_OPERATING_STATUSES.includes(source.status?.toLowerCase() ?? "");
    const status = notOperating ? `  status: ${source.status}` : "";
    console.log(`${source.nces_id}  ${source.name}  [${source.outcome ?? "not run"}]${status}`);
    if (source.message) console.log(`  ${source.message}`);
    if (source.confirmed_url) console.log(`  confirmed: ${source.confirmed_url}`);
    for (const [index, candidate] of source.candidates.slice(0, 3).entries()) {
      console.log(`  ${index + 1}. ${candidate.url}  score ${candidate.score}`);
      console.log(`     ${candidate.reasons.join("; ")}`);
    }
  }
}

function printEval(report: EvalReport): void {
  for (const { line, reason } of report.invalid) console.error(`line ${line}: ${reason}`);
  for (const miss of report.misses) {
    console.log(`miss ${miss.ncesId}: expected ${miss.expectedUrl}, ${miss.detail}`);
  }
  console.log(`labelled:   ${report.labelled}`);
  console.log(`hit at 1:   ${report.hitAt1}`);
  console.log(`hit at 3:   ${report.hitAt3}`);
  console.log(`not found:  ${report.notFound}`);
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
