import { describe, expect, it } from "vitest";
import { isPublicAddress } from "../src/discovery/address.ts";
import { userAgentFor } from "../src/discovery/polite-client.ts";
import { scoreLink } from "../src/discovery/score.ts";
import { urlKey } from "../src/discovery/url.ts";

describe("isPublicAddress", () => {
  it.each(["8.8.8.8", "93.184.0.1", "2606:4700::1111"])("allows %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    "0.0.0.0",
    "127.0.0.1",
    "10.0.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "::",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "2002:7f00:1::",
    "not an address",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe("urlKey", () => {
  const key = (url: string) => urlKey(new URL(url));

  it("ignores scheme, www, host case, trailing slash and fragment", () => {
    expect(key("https://WWW.District.test/Staff/#a")).toBe(key("http://district.test/Staff"));
  });

  it.each(["/staff", "/Staff?page=2", ":8080/Staff"])("keeps %s apart", (rest) => {
    expect(key(`http://district.test${rest}`)).not.toBe(key("http://district.test/Staff"));
  });
});

describe("scoreLink", () => {
  const score = (path: string, text: string) =>
    scoreLink(new URL(path, "http://district.test"), text).score;

  it("ranks a staff directory above a staff page above a contact page", () => {
    expect(score("/staff-directory", "Staff Directory")).toBeGreaterThan(score("/staff", "Staff"));
    expect(score("/staff", "Staff")).toBeGreaterThan(score("/contact-us", "Contact Us"));
  });

  it.each([
    ["/staff/login", "Staff Login"],
    ["/staff-resources", "Staff Resources"],
    ["/jobs", "Staff openings"],
    ["/news/2099/first-day", "First day of school"],
  ])("scores %s below the follow threshold", (path, text) => {
    expect(score(path, text)).toBeLessThan(2);
  });
});

describe("userAgentFor", () => {
  it("puts the address in the User-Agent", () => {
    expect(userAgentFor(" ops@district-tool.dev ")).toBe(
      "agency-directory-pipeline/0.1 (+mailto:ops@district-tool.dev)",
    );
  });

  it.each([undefined, "", "me", "you@example.com", "you@mail.example.org", "a@b.test"])(
    "refuses %j",
    (value) => {
      expect(() => userAgentFor(value)).toThrow("CONTACT_EMAIL");
    },
  );
});
