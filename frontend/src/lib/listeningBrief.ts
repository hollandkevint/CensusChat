import raw from '@/data/listening-brief.json';

export interface PlacesMeasure {
  measureId: string;
  label: string;
  value: number | null;
  low: number | null;
  high: number | null;
  unit: '%';
  dataValueType: string;
  status: 'published' | 'not-published';
  suppressionNote?: string;
}

export interface ListeningBriefCounty {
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
    variableCodes: Record<string, string>;
  };
  places: PlacesMeasure[];
  hrsa: {
    activeSiteRecords: number;
    sourceRowCount: number;
    recordDate: string;
    status: 'published';
  };
}

export interface ListeningBriefData {
  schemaVersion: string;
  generatedOn: string;
  defaultFips: string;
  question: string;
  sources: {
    acs: Source;
    places: Source & { year: string; release: string; query: string };
    hrsa: Source & { release: string };
  };
  counties: ListeningBriefCounty[];
}

export interface Source {
  id: string;
  publisher: string;
  label: string;
  vintage?: string;
  grain: string;
  estimateType: string;
  denominator: string;
  url: string;
  landingUrl?: string;
  snapshotUrl?: string;
  retrievedOn: string;
  terms: string;
}

export const listeningBrief = raw as ListeningBriefData;

const countyByFips = new Map(listeningBrief.counties.map((county) => [county.fips, county]));

export function getListeningBrief(fips: string): ListeningBriefCounty {
  return countyByFips.get(fips) ?? countyByFips.get(listeningBrief.defaultFips)!;
}

export function getPlacesMeasure(county: ListeningBriefCounty, measureId: string): PlacesMeasure {
  const measure = county.places.find((item) => item.measureId === measureId);
  if (!measure) throw new Error(`Missing PLACES measure ${measureId} for ${county.fips}`);
  return measure;
}

export function formatPercent(value: number | null): string {
  return value === null ? 'Not published' : `${value.toFixed(1)}%`;
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

export function buildListeningBriefText(county: ListeningBriefCounty): string {
  const placesLines = county.places.map((measure) => {
    if (measure.status !== 'published' || measure.value === null) {
      return `- ${measure.label}: Not published in pinned PLACES release (not zero; do not infer).`;
    }
    return `- ${measure.label}: ${formatPercent(measure.value)} (95% CI ${formatPercent(measure.low)}–${formatPercent(measure.high)}).`;
  });

  return [
    `CensusChat — Hospital Listening Brief`,
    `${county.name}, ${county.state} · FIPS ${county.fips}`,
    `Question: ${listeningBrief.question}`,
    '',
    'First action',
    'Ask participants how they get to care on a typical week and what happens when transportation, food, or coverage gets in the way. This evidence is a prompt for listening, not proof of what residents experience.',
    '',
    'ACS context (2020–2024 5-year estimates)',
    `- Population: ${formatCount(county.acs.population)}`,
    `- Age 65+: ${formatPercent(county.acs.age65PlusPct)}`,
    `- Below poverty level: ${formatPercent(county.acs.povertyPct)}`,
    `- Occupied housing units with no vehicle: ${formatPercent(county.acs.noVehiclePct)}`,
    `- Uninsured ages 19–64: ${formatPercent(county.acs.uninsured19to64Pct)}`,
    '',
    'CDC PLACES modeled county estimates (2025 release; 2023 data)',
    ...placesLines,
    '',
    `HRSA listed active service-delivery site records: ${formatCount(county.hrsa.activeSiteRecords)}`,
    'This is a site-record count, not provider capacity, appointment availability, travel time, quality, or an access rate.',
    '',
    'Local questions',
    `- What makes getting to care difficult in ${county.name} on a typical week?`,
    '- Which populations or neighborhoods could this county-level picture miss?',
    '- What would we need to hear from residents before choosing an intervention?',
    '',
    `Sources: ${listeningBrief.sources.acs.url}; ${listeningBrief.sources.places.landingUrl}; ${listeningBrief.sources.hrsa.url}`,
    `Built from the pinned ${listeningBrief.schemaVersion} data slice on ${listeningBrief.generatedOn}.`,
  ].join('\n');
}
