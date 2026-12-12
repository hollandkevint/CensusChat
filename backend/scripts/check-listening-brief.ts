/**
 * Rebuild the public listening-brief slice in a fresh temporary DuckDB.
 *
 * This script deliberately never opens backend/data/census.duckdb. It checks
 * the pinned, normalized ACS/PLACES/HRSA rows used by the public page, joins
 * them by county FIPS, and emits a deterministic digest for parity checks.
 *
 * Usage:
 *   npx ts-node scripts/check-listening-brief.ts
 */

import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';

type BriefMeasure = {
  measureId: string;
  label: string;
  value: number | null;
  low: number | null;
  high: number | null;
  unit: string;
  dataValueType: string;
  status: 'published' | 'not-published';
  suppressionNote?: string;
};

type BriefData = {
  schemaVersion: string;
  generatedOn: string;
  canonicalSha256?: string;
  counties: Array<{
    fips: string;
    name: string;
    state: string;
    acs: {
      population: number;
      age65PlusPct: number;
      povertyPct: number;
      noVehiclePct: number;
      uninsured19to64Pct: number;
      broadbandPct: number;
    };
    places: BriefMeasure[];
    hrsa: { activeSiteRecords: number; sourceRowCount: number; recordDate: string; status: string };
  }>;
};

const DATA_PATH = path.resolve(__dirname, '../../frontend/src/data/listening-brief.json');
const EXPECTED_MEASURES = ['ACCESS2', 'LACKTRPT', 'FOODINSECU'];

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function rows(conn: DuckDBConnection, query: string): Promise<Record<string, unknown>[]> {
  const reader = await conn.runAndReadAll(query);
  return reader.getRowObjects() as Record<string, unknown>[];
}

async function main(): Promise<void> {
  const data = JSON.parse(readFileSync(DATA_PATH, 'utf8')) as BriefData;
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'censuschat-listening-brief-'));
  const dbPath = path.join(tempDir, 'rebuild.duckdb');
  const instance = await DuckDBInstance.create(dbPath);
  const conn = await instance.connect();

  try {
    await conn.run(`
      CREATE TABLE acs_context (
        fips VARCHAR PRIMARY KEY,
        county_name VARCHAR NOT NULL,
        state_name VARCHAR NOT NULL,
        population BIGINT NOT NULL,
        age_65_plus_pct DOUBLE,
        poverty_pct DOUBLE,
        no_vehicle_pct DOUBLE,
        uninsured_19_64_pct DOUBLE,
        broadband_pct DOUBLE
      );
      CREATE TABLE places_estimates (
        fips VARCHAR NOT NULL,
        measure_id VARCHAR NOT NULL,
        measure_label VARCHAR NOT NULL,
        value DOUBLE,
        low DOUBLE,
        high DOUBLE,
        unit VARCHAR NOT NULL,
        data_value_type VARCHAR NOT NULL,
        status VARCHAR NOT NULL,
        suppression_note VARCHAR,
        PRIMARY KEY (fips, measure_id)
      );
      CREATE TABLE hrsa_sites (
        fips VARCHAR PRIMARY KEY,
        active_site_records INTEGER NOT NULL,
        source_row_count INTEGER NOT NULL,
        record_date VARCHAR NOT NULL,
        status VARCHAR NOT NULL
      );
    `);

    for (const county of data.counties) {
      await conn.run(
        `INSERT INTO acs_context VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          county.fips,
          county.name,
          county.state,
          county.acs.population,
          county.acs.age65PlusPct,
          county.acs.povertyPct,
          county.acs.noVehiclePct,
          county.acs.uninsured19to64Pct,
          county.acs.broadbandPct,
        ]
      );
      await conn.run(
        `INSERT INTO hrsa_sites VALUES (?, ?, ?, ?, ?)`,
        [county.fips, county.hrsa.activeSiteRecords, county.hrsa.sourceRowCount, county.hrsa.recordDate, county.hrsa.status]
      );
      for (const measure of county.places) {
        await conn.run(
          `INSERT INTO places_estimates VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            county.fips,
            measure.measureId,
            measure.label,
            measure.value,
            measure.low,
            measure.high,
            measure.unit,
            measure.dataValueType,
            measure.status,
            measure.suppressionNote ?? null,
          ]
        );
      }
    }

    const coverage = await rows(conn, `
      SELECT
        (SELECT COUNT(*) FROM acs_context) AS acs_count,
        (SELECT COUNT(*) FROM places_estimates) AS places_count,
        (SELECT COUNT(*) FROM places_estimates WHERE status = 'published') AS places_published_count,
        (SELECT COUNT(*) FROM places_estimates WHERE status = 'not-published') AS places_missing_count,
        (SELECT COUNT(*) FROM hrsa_sites) AS hrsa_count,
        (SELECT COUNT(*) FROM hrsa_sites WHERE status = 'published') AS hrsa_published_count
    `);
    const stats = coverage[0];
    const expectedPlaceRows = data.counties.length * EXPECTED_MEASURES.length;
    const actualPlaceRows = Number(stats.places_count);
    const expectedMissingRows = data.counties.reduce(
      (sum, county) => sum + county.places.filter((measure) => measure.status === 'not-published').length,
      0
    );

    if (Number(stats.acs_count) !== data.counties.length || Number(stats.hrsa_count) !== data.counties.length) {
      throw new Error(`Coverage failure: ACS=${stats.acs_count}, HRSA=${stats.hrsa_count}, counties=${data.counties.length}`);
    }
    if (actualPlaceRows !== expectedPlaceRows || Number(stats.places_missing_count) !== expectedMissingRows) {
      throw new Error(`PLACES coverage failure: rows=${actualPlaceRows}/${expectedPlaceRows}, missing=${stats.places_missing_count}/${expectedMissingRows}`);
    }

    const joined = await rows(conn, `
      SELECT
        a.fips,
        a.county_name,
        a.state_name,
        a.population,
        a.age_65_plus_pct,
        a.poverty_pct,
        a.no_vehicle_pct,
        a.uninsured_19_64_pct,
        a.broadband_pct,
        p.measure_id,
        p.measure_label,
        p.value,
        p.low,
        p.high,
        p.unit,
        p.data_value_type,
        p.status,
        p.suppression_note,
        h.active_site_records,
        h.source_row_count,
        h.record_date,
        h.status AS hrsa_status
      FROM acs_context a
      JOIN places_estimates p USING (fips)
      JOIN hrsa_sites h USING (fips)
      ORDER BY a.fips, p.measure_id
    `);

    if (joined.length !== expectedPlaceRows) {
      throw new Error(`Join coverage failure: joined=${joined.length}/${expectedPlaceRows}`);
    }
    for (const row of joined) {
      if (!row.fips || !row.measure_id || !row.hrsa_status) throw new Error(`Incomplete joined row: ${JSON.stringify(row)}`);
    }

    const canonicalRows = joined.map((row) => ({
      fips: String(row.fips),
      countyName: String(row.county_name),
      stateName: String(row.state_name),
      population: Number(row.population),
      age65PlusPct: numberOrNull(row.age_65_plus_pct),
      povertyPct: numberOrNull(row.poverty_pct),
      noVehiclePct: numberOrNull(row.no_vehicle_pct),
      uninsured19to64Pct: numberOrNull(row.uninsured_19_64_pct),
      broadbandPct: numberOrNull(row.broadband_pct),
      measureId: String(row.measure_id),
      measureLabel: String(row.measure_label),
      value: numberOrNull(row.value),
      low: numberOrNull(row.low),
      high: numberOrNull(row.high),
      unit: String(row.unit),
      dataValueType: String(row.data_value_type),
      status: String(row.status),
      suppressionNote: row.suppression_note === null ? null : String(row.suppression_note),
      activeSiteRecords: Number(row.active_site_records),
      sourceRowCount: Number(row.source_row_count),
      recordDate: String(row.record_date),
      hrsaStatus: String(row.hrsa_status),
    }));
    const canonical = JSON.stringify({ schemaVersion: data.schemaVersion, generatedOn: data.generatedOn, rows: canonicalRows });
    const digest = createHash('sha256').update(canonical).digest('hex');
    if (data.canonicalSha256 && data.canonicalSha256 !== digest) {
      throw new Error(`Pinned digest mismatch: expected ${data.canonicalSha256}, rebuilt ${digest}`);
    }

    console.log(JSON.stringify({
      ok: true,
      schemaVersion: data.schemaVersion,
      counties: data.counties.length,
      joinedRows: joined.length,
      publishedPlacesRows: Number(stats.places_published_count),
      notPublishedPlacesRows: Number(stats.places_missing_count),
      hrsaSiteRecords: data.counties.reduce((sum, county) => sum + county.hrsa.activeSiteRecords, 0),
      canonicalSha256: digest,
      dbEngine: 'DuckDB temporary file; no live database opened',
    }, null, 2));
  } finally {
    conn.disconnectSync();
    instance.closeSync();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
