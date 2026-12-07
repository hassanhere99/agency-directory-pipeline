import { load } from "cheerio";

const NOT_VISIBLE =
  "head, script, style, noscript, template, svg, iframe, input[type=hidden], " +
  "[hidden], [style*='display:none' i], [style*='display: none' i]";
// A clock with seconds, or an ISO date and time: "generated at" stamps, not office hours.
const TIMESTAMP = /\d{4}-\d\d-\d\dT[\d:.+-]+Z?|\b\d{1,2}:\d\d:\d\d(\s?[ap]\.?m\.?)?/gi;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const PHONE = /(\(\d{3}\)|\b\d{3})[-. ]?\d{3}[-. ]\d{4}\b/g;
const MIN_CONTACTS = 3;

/**
 * What change detection compares: the text a reader would see, plus the addresses behind
 * mailto: and tel: links, with whitespace and timestamps taken out. See the README for what
 * this misses.
 */
export function normaliseContent(html: string): string {
  const $ = load(html);
  $(NOT_VISIBLE).remove();
  const contacts = $("a[href^='mailto:' i], a[href^='tel:' i]")
    .toArray()
    .map((a) => ($(a).attr("href") ?? "").split("?")[0]?.toLowerCase());
  // Without this, <td>a</td><td>b</td> would read "ab".
  $("body *").prepend(" ").append(" ");
  const text = $("body").text().replace(TIMESTAMP, " ").replace(/\s+/g, " ").trim();
  return [text, ...contacts].join("\n");
}

/**
 * The rule for the browser fallback: the page has a script, and the HTML as served shows
 * fewer than 3 different email addresses and phone numbers. A directory drawn by JavaScript
 * looks like that. So does a directory that only lists names, which then costs a render.
 */
export function needsBrowser(html: string): boolean {
  if (load(html)("script").length === 0) return false;
  const content = normaliseContent(html).toLowerCase();
  const emails = content.match(EMAIL) ?? [];
  const phones = (content.match(PHONE) ?? []).map((phone) => phone.replace(/\D/g, ""));
  return new Set([...emails, ...phones]).size < MIN_CONTACTS;
}
