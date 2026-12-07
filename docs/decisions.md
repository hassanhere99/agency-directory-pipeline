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
