/**
 * Turns a website value from the source file into a URL, or null if it cannot be one.
 * It only tidies the form. It does not check that the site exists.
 */
export function normaliseWebsite(raw: string): string | null {
  const value = raw.trim();
  if (value === "" || /\s/.test(value)) return null;

  // Many values are bare hosts. Plain http is assumed, since https-only sites redirect.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  const url = URL.parse(withScheme);
  if (url === null) return null;
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // Rejects email addresses typed into the website field.
  if (url.username !== "" || url.password !== "") return null;
  // Rejects placeholders such as "N/A" and typos such as "http//host".
  if (!/\.[a-z]{2,}$/.test(url.hostname)) return null;

  url.hash = "";
  return url.href;
}
