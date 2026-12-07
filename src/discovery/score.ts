/**
 * How likely a link or page is to be the staff directory. These weights are guesses. They
 * have not been tested on real district sites: use `discover eval` to check them.
 */
export type Score = { score: number; reasons: string[] };

type Rule = [pattern: RegExp, points: number, label: string];

/** Pages scoring at least this are stored as candidates. */
export const MIN_CANDIDATE_SCORE = 4;
/** Pages scoring at least this are worth fetching, to look for links to the directory. */
export const MIN_FOLLOW_SCORE = 2;

// Only the first matching rule of each list counts. Specific ones come first.
const TEXT_RULES: Rule[] = [
  [/\b(staff|employee|faculty) director(y|ies)\b/, 10, "staff directory"],
  [/\b(staff|faculty) (list|listing|contacts?)\b/, 7, "staff list"],
  [/\bdirector(y|ies)\b/, 5, "directory"],
  [/\b(staff|faculty|employees)\b/, 4, "staff"],
  [/\bcontact\b/, 2, "contact"],
  [/\b(about|our district|departments?|district office)\b/, 2, "section that may lead to it"],
];

// Applied to the last part of the path, with "-", "_" and "." read as spaces.
const PATH_RULES: Rule[] = [
  [/\b(staff|employee|faculty) ?director(y|ies)\b/, 8, "staff directory"],
  [/\bdirector(y|ies)\b/, 4, "directory"],
  [/\b(staff|faculty|employees?)\b/, 3, "staff"],
  [/\bcontact( ?us)?\b/, 1, "contact"],
  [/\b(about|about ?us|our ?district|departments)\b/, 1, "section that may lead to it"],
];

// Staff pages that are not a directory. Checked against the text and the path.
const AGAINST =
  /\b(log ?in|sign ?in|portal|intranet|web ?mail|resources|employment|jobs?|careers?)\b/;
const AGAINST_POINTS = -8;

export function scoreLink(url: URL, text: string): Score {
  const segments = decodeSafely(url.pathname).toLowerCase().split("/").filter(Boolean);
  const words = segments.map((segment) => segment.replace(/[-_.+]+/g, " "));
  const lastPart = words.at(-1) ?? "";
  const label = text.toLowerCase().replace(/\s+/g, " ").trim();
  const result: Score = { score: 0, reasons: [] };

  apply(result, label, TEXT_RULES, "link text");
  apply(result, lastPart, PATH_RULES, "URL path");
  // A page under /staff-directory/ is more likely one person than the directory itself.
  if (words.slice(0, -1).some((part) => /\b(staff|director(y|ies))\b/.test(part))) {
    add(result, 1, "a parent folder mentions staff or directory");
  }
  if (AGAINST.test(label) || words.some((part) => AGAINST.test(part))) {
    add(result, AGAINST_POINTS, "looks like a login, resources or jobs page");
  }
  return result;
}

/** Evidence from a page we fetched. Counts email links, but keeps none of the addresses. */
export function scorePage(heading: string, emailLinks: number): Score {
  const result: Score = { score: 0, reasons: [] };
  if (/\b(staff|employee|faculty)\b.*\bdirector(y|ies)\b|\bstaff directory\b/i.test(heading)) {
    add(result, 5, "page title or heading says staff directory");
  }
  if (emailLinks >= 5) add(result, 5, `page has ${emailLinks} different email links`);
  return result;
}

function apply(result: Score, value: string, rules: Rule[], where: string): void {
  const rule = rules.find(([pattern]) => pattern.test(value));
  if (rule) add(result, rule[1], `${where}: ${rule[2]}`);
}

function add(result: Score, points: number, reason: string): void {
  result.score += points;
  result.reasons.push(`${reason} (${points > 0 ? "+" : ""}${points})`);
}

function decodeSafely(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}
