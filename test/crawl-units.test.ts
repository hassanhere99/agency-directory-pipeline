import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "cheerio";
import { describe, expect, it } from "vitest";
import { needsBrowser, normaliseContent } from "../src/crawl/content.ts";
import { paginationLinks } from "../src/crawl/pagination.ts";
import { blobPath, saveBlob, sha256 } from "../src/crawl/store.ts";

describe("paginationLinks", () => {
  const links = (html: string, url = "http://district.test/staff") =>
    paginationLinks(load(html), new URL(url));
  const a = (href: string, attributes = "") => `<a href="${href}" ${attributes}>x</a>`;

  it("follows numbered query parameters and /page/N", () => {
    expect(
      links([a("?page=2"), a("/staff?const_page=3#top"), a("/staff/page/4/")].join("")),
    ).toEqual([
      "http://district.test/staff?page=2",
      "http://district.test/staff?const_page=3",
      "http://district.test/staff/page/4/",
    ]);
  });

  it("follows rel=next with any query string", () => {
    expect(links('<link rel="next" href="/staff?cursor=abc">')).toEqual([
      "http://district.test/staff?cursor=abc",
    ]);
  });

  it("treats page 1 as the page without the number", () => {
    const html = [a("?page=1"), a("?offset=0"), a("/staff/page/1"), a("?page=3")].join("");
    expect(links(html, "http://district.test/staff?page=2")).toEqual([
      "http://district.test/staff",
      "http://district.test/staff?page=3",
    ]);
  });

  it("keeps the other parameters the page already has", () => {
    const html = [a("?dept=it&page=2"), a("?dept=hr&page=2"), a("?page=2")].join("");
    expect(links(html, "http://district.test/staff?dept=it")).toEqual([
      "http://district.test/staff?dept=it&page=2",
    ]);
  });

  it("ignores other paths, hosts, parameters and non-numbers", () => {
    const html = [
      a("/news?page=2"),
      a("http://other.test/staff?page=2"),
      a("?letter=B"),
      a("?page=all"),
      a("?start=2026-01-01"),
      a("/news/next-article", 'rel="next"'),
      a("mailto:x@example.org?page=2"),
    ].join("");
    expect(links(html)).toEqual([]);
  });
});

describe("normaliseContent", () => {
  const html = (body: string) => `<html><head><title>t</title></head><body>${body}</body></html>`;

  it("ignores scripts, tokens, hidden things, timestamps and layout", () => {
    const first = html(`<script>var token = "aaa"</script><!-- build 1 -->
      <input type="hidden" value="csrf-1"><div style="display: none">one</div>
      <table><tr><td>Pat Example</td><td>Principal</td></tr></table>
      <p>Generated 10:15:02 AM 2026-01-01T10:15:02Z</p>`);
    const second = html(`<script>var token = "bbb"</script><!-- build 2 -->
      <input type="hidden" value="csrf-2"><div hidden>two</div>
      <table>  <tr> <td class="x">Pat Example</td>
      <td>Principal</td> </tr>  </table><p>Generated 23:59:59 2027-02-02T00:00:00+01:00</p>`);

    expect(normaliseContent(second)).toBe(normaliseContent(first));
    expect(normaliseContent(first)).toBe("Pat Example Principal Generated");
  });

  it("sees a changed name, and a changed address behind a link", () => {
    const person = (name: string, email: string) =>
      normaliseContent(html(`<a href="mailto:${email}?subject=x">${name}</a>`));

    expect(person("Pat", "pat@example.org")).not.toBe(person("Sam", "pat@example.org"));
    expect(person("Pat", "pat@example.org")).not.toBe(person("Pat", "pat2@example.org"));
  });

  it("keeps office hours", () => {
    expect(normaliseContent(html("Open 8:00 to 4:30"))).toBe("Open 8:00 to 4:30");
  });
});

describe("needsBrowser", () => {
  const script = "<script></script>";

  it("is true for a script page with fewer than 3 contacts", () => {
    expect(needsBrowser(`<body><div id="app"></div>${script}</body>`)).toBe(true);
    expect(needsBrowser(`<body>(555) 555-0100 office@example.org ${script}</body>`)).toBe(true);
  });

  it("is false with 3 different contacts, or no script", () => {
    const contacts = `<a href="mailto:a@example.org">A</a> b@example.org 555-555-0101`;
    expect(needsBrowser(`<body>${contacts}${script}</body>`)).toBe(false);
    expect(needsBrowser('<body><div id="app"></div></body>')).toBe(false);
  });
});

describe("saveBlob", () => {
  it("names the file by its hash and leaves no partial file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "blobs-"));
    const bytes = Buffer.from("synthetic page");

    const hash = await saveBlob(dir, bytes);
    expect(await saveBlob(dir, bytes)).toBe(hash);

    expect(hash).toBe(sha256(bytes));
    expect(await readFile(blobPath(dir, hash))).toEqual(bytes);
    expect(await readdir(join(dir, hash.slice(0, 2)))).toEqual([hash]);
    await rm(dir, { recursive: true });
  });
});
