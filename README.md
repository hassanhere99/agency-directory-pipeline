# agency-directory-pipeline

A pipeline to build a deduplicated staff directory for US school districts.

What exists today is the first step: a Postgres table of school districts (the "agency
master"), loaded from a federal file, and the project setup around it. Nothing else is
built yet.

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
