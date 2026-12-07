import type pg from "pg";
import { readCsv } from "../agencies/read-csv.ts";
import { urlKey } from "./url.ts";

export type EvalReport = {
  labelled: number;
  hitAt1: number;
  hitAt3: number;
  /** The expected URL is not among the stored candidates at all. */
  notFound: number;
  /** Every labelled district whose expected URL is not ranked first. */
  misses: { ncesId: string; expectedUrl: string; detail: string }[];
  /** Label rows that were left out of the counts. */
  invalid: { line: number; reason: string }[];
};

const HEADER_ERROR = "The first line must be: nces_id,expected_url";

/** Compares stored candidates with a hand-labelled CSV. Confirmations are ignored. */
export async function evaluate(client: pg.Client, path: string): Promise<EvalReport> {
  const report: EvalReport = {
    labelled: 0,
    hitAt1: 0,
    hitAt3: 0,
    notFound: 0,
    misses: [],
    invalid: [],
  };
  const seenIds = new Set<string>();
  let hasHeader = false;

  for await (const { line, fields } of readCsv(path, "utf-8")) {
    const [ncesId = "", expectedUrl = ""] = fields.map((field) => field.trim());
    if (!hasHeader) {
      if (ncesId !== "nces_id" || expectedUrl !== "expected_url") throw new Error(HEADER_ERROR);
      hasHeader = true;
      continue;
    }
    const expected = URL.parse(expectedUrl);
    const stored = await client.query<{ outcome: string | null; urls: string[] }>(
      `SELECT o.outcome,
              ARRAY(SELECT url FROM source_candidates s
                    WHERE s.nces_id = a.nces_id ORDER BY rank) AS urls
       FROM agencies a LEFT JOIN discovery_outcomes o USING (nces_id)
       WHERE a.nces_id = $1`,
      [ncesId],
    );
    const agency = stored.rows[0];

    if (!agency) report.invalid.push({ line, reason: `no agency with NCES id "${ncesId}"` });
    else if (!expected) report.invalid.push({ line, reason: "expected_url is not a URL" });
    else if (seenIds.has(ncesId)) report.invalid.push({ line, reason: "NCES id labelled twice" });
    else {
      seenIds.add(ncesId);
      report.labelled++;
      const wanted = urlKey(expected);
      const rank = agency.urls.findIndex((url) => urlKey(new URL(url)) === wanted) + 1;
      if (rank === 1) report.hitAt1++;
      if (rank >= 1 && rank <= 3) report.hitAt3++;
      if (rank === 0) report.notFound++;
      if (rank !== 1) {
        const detail =
          rank > 1
            ? `ranked ${rank}, first was ${agency.urls[0]}`
            : `not among ${agency.urls.length} candidates, ` +
              `outcome: ${agency.outcome ?? "discovery not run"}`;
        report.misses.push({ ncesId, expectedUrl, detail });
      }
    }
  }
  if (!hasHeader) throw new Error(HEADER_ERROR);
  return report;
}
