# Hospital Listening Brief

The public `/listening-brief` page is a small, no-signup example for one repeatable hospital community-benefit decision:

> Which access barriers should our hospital explore in its next listening session, and why?

It keeps three public-data lanes separate:

- ACS 2020–2024 5-year county estimates for population context.
- CDC PLACES 2025 county release, 2023 data, crude modeled adult prevalence with the published 95% confidence interval.
- HRSA Health Center Service Delivery and Look-Alike Sites, counted as listed active service-delivery site records by the file’s county FIPS.

The page does not rank counties, create an access score, infer community input, or describe HRSA site counts as capacity or access. A missing PLACES row remains “Not published,” not zero. Print produces a dedicated one-page county handout while the interactive page keeps the full comparison and provenance detail.

## Reproduce the slice

The committed normalized slice is `frontend/src/data/listening-brief.json`. It contains the selected real county rows, source revisions, retrieval dates, grain, denominator notes, measure status, and public source links.

```sh
cd backend
npm ci
npm run check:listening-brief-parity
npm run check:listening-brief
npm run smoke:listening-brief-mcp
npm run build
npm run smoke:listening-brief-package
```

`check:listening-brief` builds a fresh temporary DuckDB, joins ACS, PLACES, and HRSA rows by five-digit county FIPS, checks expected coverage and missingness, and emits a deterministic SHA-256 digest. It never opens or mutates `backend/data/census.duckdb`; the temporary file is removed after the check.

`check:listening-brief-parity` requires the frontend source and backend source copies to be byte-identical. The build copies the backend copy into `dist/mcp/data`, and `smoke:listening-brief-package` starts that compiled server from a temporary working directory with no frontend checkout, calls supported FIPS values, and confirms an unknown FIPS is rejected. `smoke:listening-brief-mcp` starts the source stdio MCP server with an actual MCP client and checks the same tool contract.

For the page and browser checks:

```sh
cd frontend
npm ci
NEXT_PUBLIC_SITE_URL=https://censuschat.example.com npm run build
```

The route accepts `?county=06037`, `?county=17031`, or `?county=12103`. The page’s Copy text, Export `.txt`, and Print actions all use the same selected county and source citations.

An unsupported `county` query is shown as an error with the county chooser; it does not silently fall back to Los Angeles or expose mismatched figures. The frontend build also regenerates `public/listening-brief-offline.html`, a standalone file that works from `file://` without a server, key, or network request.

## Official sources and refresh notes

- [ACS API](https://api.census.gov/data/2024/acs/acs5) — county profile and subject-table values in the existing committed snapshot.
- [CDC PLACES data page](https://data.cdc.gov/500-Cities-Places/PLACES-Local-Data-for-Better-Health-County-Data-20/swc5-untb) and [CDC PLACES FAQ](https://www.cdc.gov/places/faqs/) — modeled estimates, grain and use limits.
- [HRSA CSV download](https://data.hrsa.gov/DataDownload/DD_Files/Health_Center_Service_Delivery_and_LookAlike_Sites.csv) and [HRSA catalog entry](https://data.hrsa.gov/data/download?titlefilter=Health+Center+Program+Service+Delivery+and+Look%E2%80%93Alike+Sites) — daily site-record file and usage notes.

HRSA is refreshed daily. A refresh must download all sources, pin retrieval date and release, normalize the selected rows, verify FIPS and expected grain, preserve missing rows, run the temporary-DuckDB check, and regenerate the page/export/MCP inputs together. Do not refresh the live DuckDB from the page or from this example script.

## Known limits

- The example covers three counties, not all U.S. counties.
- PLACES values are modeled estimates; they are not community responses, person-level data, rankings, or time trends.
- HRSA site records are not a denominator, capacity, quality, travel-time, or appointment measure.
- ACS values carry survey sampling error; the page labels them as estimates.
- Live HTTP/MCP deployment was not part of this public slice; the stdio client smoke test exercises the server process and tool contract locally.
