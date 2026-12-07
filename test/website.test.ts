import { describe, expect, it } from "vitest";
import { normaliseWebsite } from "../src/agencies/website.ts";

describe("normaliseWebsite", () => {
  it.each([
    ["www.valley.example.org", "http://www.valley.example.org/"],
    ["  HTTPS://Hills.Example.org/Home#top  ", "https://hills.example.org/Home"],
    ["http://basin.example.org:80/a?b=1", "http://basin.example.org/a?b=1"],
  ])("tidies %j", (raw, expected) => {
    expect(normaliseWebsite(raw)).toBe(expected);
  });

  it.each([
    "",
    "N/A",
    "none",
    "http//www.example.org",
    "someone@example.org",
    "mailto:someone@example.org",
    "ftp://files.example.org",
    "www.example.org or example.net",
  ])("returns null for %j", (raw) => {
    expect(normaliseWebsite(raw)).toBeNull();
  });
});
