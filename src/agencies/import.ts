import type pg from "pg";
import { CCD_COLUMNS } from "./ccd-columns.ts";
import { type Encoding, readCsv } from "./read-csv.ts";
import { normaliseWebsite } from "./website.ts";

export type Rejection = { line: number; reason: string };

/** Every data row lands in exactly one of inserted, updated, unchanged, otherState or rejected. */
export type ImportReport = {
  rowsRead: number;
  inserted: number;
  updated: number;
  unchanged: number;
  otherState: number;
  rejected: Rejection[];
  /** Rows imported with a website value that could not be turned into a URL. */
  unusableWebsites: number;
};

type Agency = Record<keyof typeof CCD_COLUMNS, string>;

/**
 * Loads one state's agencies from a CCD directory file. Runs in one transaction,
 * so a file that fails part way through leaves the table as it was.
 */
export async function importAgencies(
  client: pg.Client,
  options: { path: string; state: string; encoding?: Encoding },
): Promise<ImportReport> {
  const report: ImportReport = {
    rowsRead: 0,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    otherState: 0,
    rejected: [],
    unusableWebsites: 0,
  };
  const seenIds = new Set<string>();
  let header: string[] | undefined;

  await client.query("BEGIN");
  try {
    for await (const { line, fields } of readCsv(options.path, options.encoding ?? "utf-8")) {
      if (header === undefined) {
        header = fields.map((field) => field.trim());
        checkHeader(header);
        continue;
      }
      report.rowsRead++;

      if (fields.length !== header.length) {
        const reason = `expected ${header.length} fields, found ${fields.length}`;
        report.rejected.push({ line, reason });
        continue;
      }
      const agency = toAgency(header, fields);

      if (!/^[A-Z]{2}$/.test(agency.state)) {
        report.rejected.push({ line, reason: "state is not a two letter code" });
      } else if (agency.state !== options.state) {
        report.otherState++;
      } else if (!/^[0-9]{7}$/.test(agency.ncesId)) {
        // Not padded: a short id usually means the file was re-saved by a spreadsheet.
        report.rejected.push({ line, reason: "NCES id is not 7 digits" });
      } else if (agency.name === "") {
        report.rejected.push({ line, reason: "name is empty" });
      } else if (seenIds.has(agency.ncesId)) {
        report.rejected.push({ line, reason: "NCES id appears earlier in the file" });
      } else {
        seenIds.add(agency.ncesId);
        const websiteUrl = normaliseWebsite(agency.website);
        if (agency.website !== "" && websiteUrl === null) report.unusableWebsites++;
        report[await saveAgency(client, agency, websiteUrl)]++;
      }
    }
    if (header === undefined) throw new Error("The file is empty.");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return report;
}

function checkHeader(header: string[]): void {
  const missing = Object.values(CCD_COLUMNS).filter((column) => !header.includes(column));
  if (missing.length > 0) {
    throw new Error(
      `Missing columns: ${missing.join(", ")}. Columns in the file: ${header.join(", ")}`,
    );
  }
}

function toAgency(header: string[], fields: string[]): Agency {
  const entries = Object.entries(CCD_COLUMNS).map(([key, column]) => [
    key,
    (fields[header.indexOf(column)] ?? "").trim(),
  ]);
  return Object.fromEntries(entries) as Agency;
}

async function saveAgency(
  client: pg.Client,
  agency: Agency,
  websiteUrl: string | null,
): Promise<"inserted" | "updated" | "unchanged"> {
  const values = [
    agency.ncesId,
    agency.name,
    agency.state,
    websiteUrl,
    agency.website || null,
    agency.status || null,
    agency.agencyType || null,
    agency.schoolYear || null,
  ];

  const insert = await client.query(
    `INSERT INTO agencies
       (nces_id, name, state, website_url, website_raw, status, agency_type, school_year)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (nces_id) DO NOTHING`,
    values,
  );
  if (insert.rowCount === 1) return "inserted";

  // The row exists. Write only if something differs, so updated_at means a real change.
  const update = await client.query(
    `UPDATE agencies
     SET name = $2, state = $3, website_url = $4, website_raw = $5,
         status = $6, agency_type = $7, school_year = $8, updated_at = now()
     WHERE nces_id = $1
       AND (name, state, website_url, website_raw, status, agency_type, school_year)
           IS DISTINCT FROM ($2, $3, $4, $5, $6, $7, $8)`,
    values,
  );
  return update.rowCount === 1 ? "updated" : "unchanged";
}
