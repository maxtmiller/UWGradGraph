# Course Refresh Guide

This repo keeps course and program data in generated TypeScript files. The refresh script pulls data from Waterloo APIs, parses it, and rewrites the local data files that the app imports.

## Commands

The refresh script is `scripts/refresh-courses.ts`.

Run the full refresh:

```bash
npm run refresh-courses
```

Run only the course-catalog refresh:

```bash
npm run refresh-courses -- --courses-only
```

Run only the program scaffold refresh:

```bash
npm run refresh-scaffold
```

`npm run refresh-all` currently does the same thing as `refresh-courses`.

## Scheduled Refresh

`.github/workflows/refresh-courses.yml` runs the full refresh on January 10, May 10 and September 10 (the script only reads terms that have already started), and can be started by hand from the Actions tab. It builds the site with the new data and opens a pull request if anything other than the refresh date changed.

It needs:

- a `UW_API_KEY` repository secret
- "Allow GitHub Actions to create and approve pull requests" turned on under Settings > Actions > General

Once a year, update `KUALI_CATALOG` in the script to the new academic calendar's ID.

## What Gets Regenerated

The script writes these files:

- `data/raw_courses.ts`
- `data/generated/faculties.ts`
- `data/generated/majors/*.ts`
- `data/generated/reqs/*.ts`
- `data/generated/terms/*.ts`

The generated files all include a banner telling you to run `npm run refresh-courses` to update them.

## Required APIs

### 1. Waterloo OpenData API v3

Base URL:

```text
https://openapi.data.uwaterloo.ca
```

Official docs:

- https://openapi.data.uwaterloo.ca/api-docs/index.html
- https://uwaterloo.atlassian.net/wiki/spaces/UWAPI/pages/34025641600/Getting+Started+-+OpenAPI

The script sends the API key in the `X-API-KEY` header.

Required environment variable:

```bash
UW_API_KEY=your_key_here
```

Endpoints used:

- `GET /v3/Terms`
- `GET /v3/Courses/{termCode}`
- `GET /v3/Subjects`

What this API provides:

- the list of recent academic terms
- course catalog records for those terms
- subject metadata used when building faculty summaries

### 2. Kuali Academic Calendar API

Base URL:

```text
https://uwaterloocm.kuali.co/api/v1/catalog
```

Catalog ID used by this repo:

```text
67e557ed6ed2fe2bd3a38956
```

No separate API key is used for Kuali in this script.

Endpoints used:

- `GET /programs/{catalogId}?q=`
- `GET /program/{catalogId}/{programPid}`

What this API provides:

- undergraduate majors
- program detail pages
- requirement HTML for each program
- term-by-term schedules for some programs

## How The Refresh Works

The script runs in two phases.

### Phase 1: Course data

This phase rebuilds `data/raw_courses.ts`.

1. Fetch all academic terms from Waterloo OpenData.
2. Keep only the most recent `TERMS_BACK` terms, which is currently `3`.
3. Fetch all courses for each selected term.
4. Deduplicate repeated course records across terms.
5. Filter out non-undergraduate or otherwise invalid records.
6. Parse the course `requirementsDescription` into:
   - prerequisites
   - corequisites
   - antirequisites
   - major restrictions
   - seasonal offering hints
7. Write the normalized course list to `data/raw_courses.ts`.

Notes:

- The script only keeps 100- to 400-level courses in this phase.
- It skips transfer-credit courses.
- It infers units from catalog number suffixes unless there is an override in `data/overrides/units.ts`.
- A few courses have wording the parser can't read. Their prerequisites are set by hand in `data/overrides/prereqs.ts`, so check them when the calendar year changes.
- If `UW_API_KEY` is missing or invalid, this phase will fail.

### Phase 2: Program scaffold

This phase rebuilds `data/generated/`.

1. Fetch UW subjects.
2. Fetch all Kuali programs for the configured catalog year.
3. Keep only programs whose credential type is `Major`.
4. Fetch each program’s detail page.
5. Parse requirement HTML into internal requirement groups.
6. Build a suggested term plan when possible.
7. Deduplicate overlapping program variants.
8. Write one requirements file and one term-plan file per program.
9. Write one majors registry file per faculty.
10. Write `data/generated/faculties.ts`.

Notes:

- If the UW subjects request fails, the script skips that metadata and continues.
- Kuali does not use a separate API key in this repo.
- Some math programs are treated specially:
  - `Mathematics` is the parent BMath program
  - several programs are exposed as top-level math majors
  - the rest are treated as BMath sub-majors

## Environment Setup

Create a local `.env` file or export the variable in your shell:

```bash
UW_API_KEY=your_uw_opendata_key
```

The script loads `dotenv/config`, so local `.env` values are picked up automatically.

## Output Details

### `data/raw_courses.ts`

Contains a normalized array of course records with:

- course code
- title
- units
- description
- prerequisites
- antirequisites
- major restrictions
- seasonal availability

### `data/generated/*`

Contains generated faculty, major, requirement, and term-plan data used by the app UI.

These files are derived from the Kuali program structure and are safe to regenerate, but they should not be edited by hand.

## Common Failure Modes

- Missing `UW_API_KEY`
  - Phase 1 will fail when fetching Waterloo OpenData.
- Waterloo OpenData outage or rate limiting
  - `data/raw_courses.ts` may not refresh.
- Kuali structure changes
  - generated requirement parsing may become incomplete or inaccurate.
- Network issues
  - any failed course or program request stops the script with an error. Phase 1 may already have rewritten `data/raw_courses.ts`, so discard the changes and run it again.

## Practical Use

Use `npm run refresh-courses` when you want everything up to date.

Use `npm run refresh-scaffold` when you only want to rebuild the generated program/faculty files from Kuali.

If you are updating the app after a curriculum change, the safest order is:

1. Set `UW_API_KEY`
2. Run `npm run refresh-courses`
3. Review the generated diffs

## Source

Implementation: `scripts/refresh-courses.ts`
