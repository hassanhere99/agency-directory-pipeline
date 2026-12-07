# agency-directory-pipeline

A pipeline to build a deduplicated staff directory for US school districts.

What exists today: a Postgres table of school districts (the "agency master"), loaded from a
federal file, and discovery of each district's staff directory page. Nothing is extracted
from those pages yet.

## Setup

Needs Node 22.18 or later, pnpm, and Postgres 16 (Docker Compose, or your own server).

```sh
pnpm install
cp .env.example .env
docker compose up -d --wait
pnpm cli migrate
```

Node runs the TypeScript sources directly, so there is no build step.

## Commands

| Command                                          | What it does                                 |
| ------------------------------------------------ | -------------------------------------------- |
| `pnpm cli migrate`                               | Applies any new SQL files in `migrations/`   |
| `pnpm cli agencies import --state XX <file.csv>` | Loads one state's districts                  |
| `pnpm cli discover --state XX [--limit N]`       | Looks for each district's staff directory    |
| `pnpm cli discover eval <labels.csv>`            | Scores the ranking against your labels       |
| `pnpm cli sources list [--state XX]`             | Shows outcomes, candidates and your choices  |
| `pnpm cli sources confirm <nces_id> <url>`       | Records the right URL, chosen by you         |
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

- One request at a time, at least 2 s apart per host, or the `Crawl-delay` if longer.
  A `Crawl-delay` over 30 s means the host is skipped. Do not run two `discover` commands at
  once, as they would not know about each other.
- `robots.txt` is checked for every request, including redirect targets. A group for
  `agency-directory-pipeline` wins over `*`. A 4xx `robots.txt` allows everything. A 5xx or
  429 blocks the host. If it cannot be fetched at all, nothing is requested.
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
