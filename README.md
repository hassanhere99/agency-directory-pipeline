# agency-directory-pipeline

A pipeline to build a deduplicated staff directory for US school districts.

What exists today: a Postgres table of school districts (the "agency master"), loaded from a
federal file, discovery of each district's staff directory page, and a crawler that saves
those pages and notices when they change. Nothing is extracted from them yet.

## Setup

Needs Node 22.18 or later, pnpm, and Postgres 16 (Docker Compose, or your own server).

```sh
pnpm install
cp .env.example .env
docker compose up -d --wait
pnpm cli migrate
```

Node runs the TypeScript sources directly, so there is no build step.

The browser fallback and its tests need the headless Chromium that matches the pinned
Playwright version:

```sh
pnpm exec playwright-core install --with-deps --only-shell chromium
```

## Commands

| Command                                          | What it does                                 |
| ------------------------------------------------ | -------------------------------------------- |
| `pnpm cli migrate`                               | Applies any new SQL files in `migrations/`   |
| `pnpm cli agencies import --state XX <file.csv>` | Loads one state's districts                  |
| `pnpm cli discover --state XX [--limit N]`       | Looks for each district's staff directory    |
| `pnpm cli discover eval <labels.csv>`            | Scores the ranking against your labels       |
| `pnpm cli sources list [--state XX]`             | Shows outcomes, candidates and your choices  |
| `pnpm cli sources confirm <nces_id> <url>`       | Records the right URL, chosen by you         |
| `pnpm cli sources render <nces_id> <mode>`       | `auto`, `static` or `browser` for one source |
| `pnpm cli crawl enqueue --state XX`              | Queues one crawl job per district            |
| `pnpm cli crawl work [--until-empty]`            | Runs the queued jobs                         |
| `pnpm cli crawl status [--state XX]`             | The latest run: states, failures, changes    |
| `pnpm cli crawl schedule`                        | Shows, sets or removes the recrawl schedule  |
| `pnpm lint`                                      | Biome lint and format check                  |
| `pnpm format`                                    | Applies Biome fixes                          |
| `pnpm typecheck`                                 | TypeScript, strict                           |
| `pnpm test`                                      | Vitest. Needs the Postgres at `DATABASE_URL` |

Tests create a throwaway schema in that database and drop it afterwards.

## Importing districts

The input is the LEA (school district) directory file from the NCES Common Core of Data.
Download it by hand from <https://nces.ed.gov/ccd/files.asp>, unzip it, and put the CSV
under `data/`, which git ignores. The file name starts with `ccd_lea_029_`.

```sh
pnpm cli agencies import --state CA data/<file>.csv
```

- `--state` is matched against the `ST` column. Rows for other states are counted, not loaded.
- Every row is counted as inserted, updated, unchanged, other state, or rejected. Each
  rejected row is printed with its line number and the reason.
- Running the same file again changes nothing. A different file overwrites the stored
  values for the same NCES id, even if it is from an older school year.
- Districts missing from a newer file are left in the table.
- Closed and not yet open districts are loaded too. The `status` column says which is which.
- A website that cannot be turned into a URL is kept in `website_raw`, with `website_url` empty.
- The file is read as UTF-8, with or without a byte order mark. If it is not valid UTF-8 the
  import stops and loads nothing. Re-run with `--encoding windows-1252`.

### How the column names were checked

The importer reads `LEAID`, `LEA_NAME`, `ST`, `WEBSITE`, `SY_STATUS_TEXT`, `LEA_TYPE_TEXT`
and `SCHOOL_YEAR`. They are listed in `src/agencies/ccd-columns.ts`.

They have **not** been checked against an NCES record layout or against a file downloaded
from NCES. They were checked against public third party code that prints the header of this
file:

- <https://github.com/jeqcho/cepr_boarddocs/blob/497d20d9924f0cb1334e9e1c6a37039fbe863ce6/deliverable2/merge_nces.ipynb>
- <https://github.com/nataliazaliskovaia/Individual-Project-HI/blob/282d99a035d209a45952967504bb3d7a27037a51/microbit.ipynb>

If a column is missing, the import stops, names it, and lists the columns the file does have.

## Finding staff directories

Set `CONTACT_EMAIL` in `.env` to an address you read. It goes in the User-Agent, and
`discover` stops without it.

```sh
pnpm cli migrate
pnpm cli discover --state CA --limit 20
pnpm cli sources list --state CA
pnpm cli sources confirm <nces_id> <url>
```

For each district it reads `robots.txt`, the home page and `/sitemap.xml`, scores links by
their text and URL path, and follows the most promising ones. A fetched page scores more if
its title or heading says staff directory, or it has five or more different email links.
Email addresses are counted, not stored.

**The scoring weights in `src/discovery/score.ts` are guesses. They have not been tested on
real district sites.** So far discovery has only run against synthetic sites on one machine.

Each district gets one outcome: `found`, `nothing_found`, `blocked_by_robots` or `error`,
with a message where there is something to say. `found` means there are candidates, not that
the first one is right.

- Districts whose `SY_STATUS_TEXT` is `Closed`, `Inactive` or `Future` are skipped and
  counted, and `sources list` still shows them. `--include-closed` checks them too. Any other
  or empty value counts as open. NCES
  [lists those three as nonoperating](https://nces.ed.gov/ccd/tables/202223_summary_1.asp).
  The exact strings are **not** checked against NCES or a downloaded LEA file: they come from
  a [third party copy of the 2017-18 school record layout](https://github.com/mpatricia01/public_requests_eda/blob/b358ed55a8041f7abe8443548bcd4a2b13ab625f/data/ccd_directory_dictionary_1718.csv).
- `--limit N` takes districts never checked first, then those checked longest ago.
- `--max-depth` (default 2) is how many links away from the home page it will fetch.
- `--max-requests` (default 15) counts every request for a site, including `robots.txt`,
  redirects and retries.
- Running again replaces the outcome. Candidates are replaced only when the home page could
  be read, so they can be older than the outcome shown.
- A confirmed URL is stored separately. Discovery never changes it.

### How it behaves towards sites

- At least 2 s between requests to a host, or the `Crawl-delay` if longer. A `Crawl-delay`
  over 30 s means the host is skipped. The delay is kept in memory, so `discover` and
  `crawl work` take a lock in Postgres and only one of them runs at a time.
- `robots.txt` is checked for every request, including redirect targets. A group for
  `agency-directory-pipeline` wins over `*`. A 4xx `robots.txt` allows everything. A 5xx or
  429 blocks the host. If it cannot be fetched at all, nothing is requested. It is read
  again after 24 hours.
- After a 429 nothing more is sent for that district in that run. A 401 or 403 is not retried.
- Only `http` and `https`, and only public addresses, checked again on every redirect.
- It connects directly and ignores `HTTP_PROXY`.

### What it cannot find

- Links or directories drawn by JavaScript, including many drop-down menus and search boxes.
- Pages reached only by a `<meta refresh>`, a form, or a button that is not a link.
- Pages that need a login.
- A directory whose link text and URL use none of the words in `score.ts`, including other
  languages.
- Pages only listed in a sitemap that is not at `/sitemap.xml`, or is a `.gz` file. From a
  sitemap index only the first three files are read.
- Anything beyond the depth or request limits.

A directory on another host is listed as a candidate with the host noted, and is never
fetched. This includes links back to a district's old domain after it has moved. Some
districts have one directory per school and no single page, and `confirm` takes one URL.

### Checking the ranking

1. Copy `labels/discovery.csv`, which holds only the header `nces_id,expected_url`.
2. Pick districts without looking at the candidates, for example every tenth NCES id.
3. For each, find the staff directory yourself in a browser, starting from the district's
   home page, and add a line with the id and the address. Leave out districts that have no
   directory, and note how many there were.
4. Run `discover` for them, then `pnpm cli discover eval <your file>`.

The output is the number labelled, hit at 1, hit at 3 (which includes hit at 1), not found
(not among the stored candidates at all), and one line for every label not ranked first.
Rows with an unknown id, an unreadable URL or a repeated id are reported and not counted.
Confirmed URLs are ignored.

Two URLs are the same page if they differ only in `http` or `https`, a leading `www.`, the
letter case of the host, a trailing slash or the `#fragment`. Path case and the query string
must match.

## Crawling the directories

```sh
pnpm cli migrate
pnpm cli crawl enqueue --state CA --limit 20
pnpm cli crawl work --until-empty
pnpm cli crawl status --state CA
```

**This has only run against synthetic sites on one machine.** No real district site has been
crawled, so the pagination rules, the browser rule and the change detection are untested on
real pages.

### Which URL is crawled

The URL you confirmed, which may be on another company's host. Otherwise the best ranked
candidate on the district's own site, unless `--confirmed-only` is set. Districts with
neither are counted and listed as `no_source`. Closed, inactive and future districts are
listed as `not_operating` and skipped, unless `--include-closed`.

A crawl stays on the host of that URL and its subdomains. A redirect to another host fails
and names the target, so you can confirm it if it is right.

### Pagination

Followed, only to the same host and path:

- `rel="next"`, on a `<link>` or an `<a>`
- numbered links where only a page parameter differs (`page`, `pg`, `paged`, `pagenum`,
  `pagenumber`, `offset`, `start`, or a name ending in `_page`), or a `/page/N` ending

Not followed: "load more" buttons, infinite scroll, form posts (including ASP.NET
postbacks), links that only run a script, A to Z or department tabs, one directory per
school, and "next" links to a different path without `rel="next"`. These crawl as one page
and nothing says so.

`--max-pages` (default 20) caps pages per district, and `--max-requests` (default 200) caps
all requests for one attempt at a district. If either stops a crawl, the district is marked
truncated.

### When the browser is used

Every page is first fetched without a browser. The first HTML page of a district is also
rendered in headless Chromium if it **has a script and shows fewer than 3 different email
addresses and phone numbers** as served. The choice then holds for all its pages.
`sources render <nces_id> static|browser` overrides it. The rule is a guess: a footer with
three phone numbers hides a script-drawn directory, and a directory of names without
contacts is rendered for nothing.

The browser has no network of its own. It is given a proxy that drops every connection, and
what it gets is what we intercept and fetch for it, so `robots.txt`, the delay, the request
cap, the size limit and the public address rule apply to it.

- It gets the document already fetched, then scripts and `GET` data requests. These may be
  on other hosts. A script is fetched once per district.
- It gets no images, styles, fonts, media, frames, popups, service workers or WebSockets.
- No `POST`, no cookies, and a script cannot move the page elsewhere. Directories that need
  any of these will not render.
- It waits until the network has been quiet for half a second. Content requested after a
  longer pause is missed.

#### The sandbox

Chromium runs **with its sandbox on**. If it cannot start that way, the district fails with a
message saying so, and nothing is retried without it. The sandbox cannot start as root, in
some containers, or where unprivileged user namespaces are restricted, as on recent Ubuntu
(`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` allows them, for the whole
machine).

`CRAWL_BROWSER_SANDBOX=off` turns it off, and the worker says so when it starts. A browser
bug in a hostile page could then run code as your user: read your files, reach your network
and bypass every rule above. Use it only in a container or virtual machine with nothing in it
worth stealing. The tests set it themselves when run as root.

Gaps that remain:

- The sandbox limits what a browser bug can do, but does not rule one out.
- Whether Chromium makes DNS lookups of its own for names on a page was not checked.
- That the proxy also stops WebTransport was checked by hand, not by a test.

### What is stored

Page bodies go to `data/pages/` (or `DATA_DIR`), named by their SHA-256 and written
atomically. They contain staff names and contacts: `data/` is ignored by git, and nothing
here deletes old files. `page_fetches` has one row per page per run: URL, HTTP status, static
or browser, when, and the hashes. For a rendered page both the served body and the final
document are kept. Responses to the browser's data requests are not kept. Failures that
returned no page are recorded on the district, not here.

### What counts as a change

The hash compared is of the visible text plus the addresses behind `mailto:` and `tel:`
links. Removed first: the `<head>`, scripts, styles, comments, `<noscript>`, `<template>`,
SVG, frames, hidden inputs, elements with `hidden` or an inline `display:none`, runs of
whitespace, ISO date-times and clock times with seconds. A file that is not HTML is compared
byte for byte.

- Reported as changed without a staff change: news, banners, menus, visitor counters, dates
  written in words, random ordering, one person added early shifting every later page, a
  switch between static and browser, and any change to the normalisation itself.
- Missed: anything only in attributes (`title`, `alt`, `data-*`), images of text, addresses
  hidden by obfuscation such as Cloudflare's email protection, and a directory the crawl did
  not render or paginate (an empty shell always looks unchanged).
- Content hidden by a CSS class or file is still counted.
- A page is reported as gone only when the latest crawl of its district was complete: not
  truncated, and with nothing refused or missing. A district where the browser is refused
  something on every run therefore never reports a gone page.

`ETag` and `Last-Modified` are not used: every page is downloaded each run.

### Jobs, retries and being killed

One job per district in [pg-boss](https://github.com/timgit/pg-boss), a job queue in
Postgres. A district with an unfinished job is not queued again (`already_queued`).

- Network errors, 5xx and 429 are retried 3 times, after about 1, 2 and 4 minutes or up to
  twice that, then show as `failed` with the reason. `robots.txt`, refused addresses, 401,
  403, 404 on the first page and redirects off the host fail at once.
- Pages are saved as they arrive. A retry, or a restart after the worker was killed, does
  not fetch the saved pages of that run again.
- After `SIGKILL` the job stays `running` until a worker sees that its heartbeat (30 s) has
  stopped, then waits the retry delay, so expect a few minutes. `--until-empty` waits for it.
- Ctrl+C or `SIGTERM` puts the district in progress back in the queue. It uses up a retry.
- Only one worker (or `discover`) can run per database. The lock is a Postgres session lock,
  so connect directly, not through a transaction pooler. Two separate databases would not
  know about each other.

### Recrawl schedule

Off until you set it. Times are UTC.

```sh
pnpm cli crawl schedule --state CA --cron "0 3 * * 1"
pnpm cli crawl schedule
pnpm cli crawl schedule --state CA --off
```

The `enqueue` flags can be added. It fires only while `crawl work` runs without
`--until-empty`. It is set to send one catch-up run if the time passed while no worker was
running, which has not been tested.
