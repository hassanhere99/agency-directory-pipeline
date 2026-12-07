# Decisions

## Run TypeScript directly on Node

- Choice: Node 22 type stripping, `tsc` only for type checking.
- Rejected: a build step, or a runner such as `tsx`.
- Why: one less tool and no compiled output to keep in step.
- Cost: needs Node 22.18 or later, `.ts` import paths, and no enums or parameter properties.

## Biome for lint and format

- Choice: Biome with its recommended rules.
- Rejected: ESLint plus Prettier.
- Why: one dependency and a very short config.
- Cost: fewer rules, notably less type-aware linting.

## Hand-written SQL, no ORM

- Choice: SQL files applied by a small runner using `pg`.
- Rejected: an ORM or a migration library.
- Why: the schema and queries are readable as they are.
- Cost: forward only. No rollback files, and an edited, already applied file is not detected.

## NCES id as text primary key

- Choice: the seven digit `LEAID` as `text`. Short ids are rejected, not padded.
- Rejected: an integer column, or a generated key.
- Why: leading zeros are part of the id, and it is stable enough to upsert on.
- Cost: if NCES reissues an id, the old and new rows are not linked.

## One transaction per import, one row at a time

- Choice: insert, then update only if the row differs.
- Rejected: `COPY` into a staging table and merge.
- Why: simple to read, exact counts, and no half-loaded file.
- Cost: up to two round trips per row, which would be slow for much larger inputs.

## Explicit file encoding

- Choice: strict UTF-8 by default, `--encoding windows-1252` when asked.
- Rejected: guessing the encoding.
- Why: a wrong guess silently damages names.
- Cost: a second run when the file is not UTF-8.

## Websites are tidied, not checked

- Choice: normalise the form, assume `http` when no scheme, keep the raw value.
- Rejected: requesting each site during import.
- Why: the import works offline and gives the same result every time.
- Cost: a stored URL may be dead or wrong.

## Crawlee 4.0

- Choice: `@crawlee/cheerio` 4.0, the current major release.
- Rejected: the 3.x line, or plain `fetch` and a loop.
- Why: later crawling uses the same queue, retries and parsing.
- Cost: 4.0 is new. The notes below describe 4.0.0 and need checking on upgrade.

## All requests go through our own HTTP client

- Choice: `PoliteHttpClient` does robots.txt, delays, address checks, size limit and the
  request cap. Crawlee's `respectRobotsTxtFile` and `sameDomainDelaySecs` are off.
- Rejected: Crawlee's own options.
- Why: in 4.0.0 a `robots.txt` that cannot be fetched allows everything, redirect targets are
  not checked against `robots.txt`, and nothing limits response size or private addresses.
  Crawlee calls the client once per redirect hop, so one place covers every request.
- Cost: we own that code, and an extra dependency (`undici`) to check addresses at connect
  time.

## No crawl state on disk

- Choice: a new in-memory Crawlee storage for each site.
- Rejected: the default `./storage` directory.
- Why: no run can skip a URL because an earlier one saw it, and sites share no queue.
- Cost: an interrupted site starts again from its home page.

## Crawlee defaults changed for discovery

- Choice: one retry, no retry after 401, 403 or 429, Crawlee's log off.
- Rejected: the defaults of three retries, including for 403.
- Why: fewer requests to sites that refused, and failures are stored per district.
- Cost: set `CRAWLEE_LOG_LEVEL` to see Crawlee's own messages. A 404 reaches the request
  handler as a normal response, so the handlers check the status.

## Human decisions in their own table

- Choice: `source_confirmations`, which only `sources confirm` writes.
- Rejected: a flag on the candidate row.
- Why: candidates are deleted and rewritten, and a typed URL may not be a candidate.
- Cost: a confirmed URL that stops working is not noticed.

## Candidates survive a failed run

- Choice: replace candidates only when the home page was read.
- Rejected: always replacing them.
- Why: one bad day for a site should not erase what was found.
- Cost: candidates can be older than the outcome beside them.

## Hand-set scoring weights

- Choice: a short list of patterns and points, with each match stored as a reason.
- Rejected: a trained classifier.
- Why: there is no labelled data yet, and a wrong result can be explained.
- Cost: the weights are guesses until `discover eval` has been run on real labels.

## Skip districts that are not operating

- Choice: skip `Closed`, `Inactive` and `Future` unless `--include-closed`. Unknown or empty
  status counts as open.
- Rejected: crawling every district, or only those marked `Open`.
- Why: no requests for districts that should not be in the directory, and a new or misread
  value cannot silently drop a district.
- Cost: it is the status at the start of the school year, so a later closure is missed.
