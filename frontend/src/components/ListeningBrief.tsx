'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  buildListeningBriefText,
  formatCount,
  formatPercent,
  getListeningBriefGuidance,
  getListeningBrief,
  getPlacesMeasure,
  isSupportedFips,
  listeningBrief,
  type ListeningBriefCounty,
  type ListeningBriefGuidance,
  type PlacesMeasure,
} from '@/lib/listeningBrief';

const MEASURE_IDS = ['ACCESS2', 'LACKTRPT', 'FOODINSECU'] as const;

function EvidenceBadge({ type }: { type: 'estimate' | 'modeled' | 'listed' }) {
  const label = type === 'estimate' ? 'Survey estimate' : type === 'modeled' ? 'Modeled estimate' : 'Listed sites';
  return (
    <span className="inline-flex rounded-full border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-600">
      {label}
    </span>
  );
}

function PlaceMeasureCard({ measure }: { measure: PlacesMeasure }) {
  const published = measure.status === 'published' && measure.value !== null;
  return (
    <article className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-sm font-semibold leading-5 text-slate-900">{measure.label}</h3>
        <EvidenceBadge type="modeled" />
      </div>
      {published ? (
        <>
          <p className="mt-5 text-3xl font-semibold tracking-tight text-slate-950">{formatPercent(measure.value)}</p>
          <p className="mt-1 text-xs text-slate-500">
            95% confidence interval: {formatPercent(measure.low)}–{formatPercent(measure.high)}
          </p>
          <p className="mt-3 text-xs leading-5 text-slate-600">
            PLACES {measure.dataValueType.toLowerCase()}; this is a model-based estimate, not a count of named people.
          </p>
        </>
      ) : (
        <>
          <p className="mt-5 text-lg font-semibold text-slate-700">Not published</p>
          <p className="mt-2 text-xs leading-5 text-slate-600">{measure.suppressionNote}</p>
        </>
      )}
    </article>
  );
}

function formatComparisonValue(measure: PlacesMeasure): string {
  if (measure.status !== 'published' || measure.value === null) return 'Not published';
  return `${formatPercent(measure.value)} (${formatPercent(measure.low)}–${formatPercent(measure.high)})`;
}

function SourceLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-900"
    >
      {children}
    </a>
  );
}

function PrintHandout({ county, guidance }: { county: ListeningBriefCounty; guidance: ListeningBriefGuidance }) {
  const firstAction = guidance.firstAction.replace(/^Ask:\s*/, '');
  const hiddenAcs = new Set(
    guidance.leadMetric.includes('noVehiclePct') && guidance.leadMetric.includes('age65PlusPct')
      ? ['noVehiclePct', 'age65PlusPct']
      : guidance.leadMetric.includes('noVehiclePct')
        ? ['noVehiclePct']
        : []
  );
  const hiddenPlaces = guidance.leadMetric.includes('places:FOODINSECU')
    ? new Set(['FOODINSECU'])
    : county.fips === '12103'
      ? new Set(['LACKTRPT', 'FOODINSECU'])
      : new Set<string>();
  const acsRows: Array<[string, string, string, string]> = [
    ['population', 'Population', formatCount(county.acs.population), 'people'],
    ['age65PlusPct', 'Age 65+', formatPercent(county.acs.age65PlusPct), 'population'],
    ['povertyPct', 'Below poverty', formatPercent(county.acs.povertyPct), 'population'],
    ['noVehiclePct', 'No vehicle', formatPercent(county.acs.noVehiclePct), 'occupied housing units'],
    ['uninsured19to64Pct', 'Uninsured, ages 19–64', formatPercent(county.acs.uninsured19to64Pct), 'civilian noninstitutionalized population ages 19–64'],
  ];
  const placesRows = county.places.filter((measure) => !hiddenPlaces.has(measure.measureId));

  return (
    <article className="print-handout" aria-label={`${county.name} printable listening brief`}>
      <div className="print-head">
        <div>
          <p className="print-kicker">CensusChat · hospital listening brief</p>
          <h1>{county.name}</h1>
          <p>{county.state} · county FIPS {county.fips}</p>
        </div>
        <p className="print-date">Pinned slice<br />{listeningBrief.generatedOn}</p>
      </div>
      <section className="print-lead">
        <p className="print-kicker">Local lead</p>
        <h2>{guidance.localLead}</h2>
        <p><strong>Ask this first:</strong> {firstAction}</p>
      </section>
      <div className="print-grid">
        <section className="print-card">
          <h3>ACS context</h3>
          <p className="print-meta">2020–2024 5-year survey estimates</p>
          <dl>
            {acsRows.filter(([id]) => !hiddenAcs.has(id)).map(([, label, value, denominator]) => (
              <div key={label} className="print-stat"><dt>{label}</dt><dd>{value}</dd><span>{denominator}</span></div>
            ))}
          </dl>
          <p className="print-note">Survey estimates carry sampling error. Denominators vary by measure.</p>
        </section>
        <section className="print-card">
          <h3>CDC PLACES signals</h3>
          <p className="print-meta">2023 modeled crude prevalence · 2025 release</p>
          <dl>
            {placesRows.map((measure) => (
              <div key={measure.measureId} className="print-stat">
                <dt>{measure.label}</dt>
                <dd>{measure.status === 'published' && measure.value !== null ? `${formatPercent(measure.value)} (${formatPercent(measure.low)}–${formatPercent(measure.high)})` : 'Not published'}</dd>
                <span>{measure.status === 'published' ? 'adults · 95% CI' : 'not zero; do not infer'}</span>
              </div>
            ))}
          </dl>
          <p className="print-note">Model estimates are not rankings, trends, counts of named people, or community input.</p>
        </section>
        <section className="print-card">
          <h3>HRSA listed sites</h3>
          <div className="print-stat print-big-stat"><dd>{formatCount(county.hrsa.activeSiteRecords)}</dd><span>active service-delivery site records</span></div>
          <p className="print-note">A record count is not capacity, appointment availability, travel time, quality, or an access rate.</p>
          <h3 className="print-follow-up-heading">Follow-up questions</h3>
          <ul className="print-questions">
            {guidance.localQuestions.slice(1).map((question) => <li key={question}>{question}</li>)}
          </ul>
        </section>
      </div>
      <footer className="print-footer">
        <p><strong>Sources and limits.</strong> County figures are joined by FIPS in the pinned {listeningBrief.schemaVersion} slice. ACS retrieved {listeningBrief.sources.acs.retrievedOn}; CDC PLACES retrieved {listeningBrief.sources.places.retrievedOn}; HRSA retrieved {listeningBrief.sources.hrsa.retrievedOn}.</p>
        <p><SourceLink href={listeningBrief.sources.acs.url}>ACS endpoint</SourceLink> · <SourceLink href={listeningBrief.sources.places.landingUrl!}>CDC PLACES dataset</SourceLink> · <SourceLink href="https://www.cdc.gov/places/faqs/">PLACES FAQ</SourceLink> · <SourceLink href={listeningBrief.sources.hrsa.url}>HRSA download</SourceLink></p>
        <p>Use these public figures to choose what to ask next. They do not represent community input, clinical advice, regulatory compliance, or a recommendation to fund an intervention.</p>
      </footer>
    </article>
  );
}

interface ListeningBriefProps {
  initialCountyParam?: string;
}

export default function ListeningBrief({ initialCountyParam }: ListeningBriefProps) {
  const initialInvalidFips = initialCountyParam !== undefined && !isSupportedFips(initialCountyParam) ? initialCountyParam : null;
  const [fips, setFips] = useState(initialInvalidFips === null && initialCountyParam ? initialCountyParam : listeningBrief.defaultFips);
  const [invalidFips, setInvalidFips] = useState<string | null>(initialInvalidFips);
  const [notice, setNotice] = useState<string | null>(null);
  const county = useMemo(() => getListeningBrief(fips), [fips]);
  const guidance = useMemo(() => getListeningBriefGuidance(county), [county]);
  const firstAction = guidance.firstAction.replace(/^Ask:\s*/, '');
  const plainText = useMemo(() => buildListeningBriefText(county), [county]);

  useEffect(() => {
    const values = new URLSearchParams(window.location.search).getAll('county');
    if (values.length === 0) {
      setFips(listeningBrief.defaultFips);
      setInvalidFips(null);
      return;
    }
    if (values.length === 1 && isSupportedFips(values[0])) {
      setFips(values[0]);
      setInvalidFips(null);
      return;
    }
    setInvalidFips(values.join(',') || '(empty)');
  }, []);

  function selectCounty(nextFips: string) {
    setFips(nextFips);
    const url = new URL(window.location.href);
    url.searchParams.set('county', nextFips);
    window.history.replaceState({}, '', url);
    setNotice(null);
    setInvalidFips(null);
  }

  async function copyBrief() {
    try {
      await navigator.clipboard.writeText(plainText);
      setNotice('Copied a meeting-ready text brief.');
    } catch {
      setNotice('Copy was blocked by this browser. Use Export or select the brief text manually.');
    }
  }

  function exportBrief() {
    const blob = new Blob([plainText], { type: 'text/plain;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = `censuschat-${county.fips}-listening-brief.txt`;
    anchor.click();
    URL.revokeObjectURL(href);
    setNotice('Downloaded a copyable text brief.');
  }

  function printBrief() {
    window.print();
  }

  return (
    <main className="listening-brief-shell min-h-screen bg-[#f7f8f5] px-4 py-6 text-slate-950 sm:px-6 sm:py-10">
      <div className="mx-auto max-w-6xl">
        <nav className="no-print text-sm text-slate-500">
          <Link href="/" className="font-medium text-slate-700 hover:underline">CensusChat</Link>
          <span className="mx-2">/</span>
          <span>Hospital Listening Brief</span>
        </nav>

        <header className="mt-8 max-w-4xl border-b border-slate-300 pb-8">
          <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#bd3b1f]">CensusChat · no signup · no key</p>
          <h1 className="mt-3 text-4xl font-semibold tracking-tight text-slate-950 sm:text-6xl">Hospital Listening Brief</h1>
          <p className="mt-4 max-w-3xl text-lg leading-8 text-slate-700 sm:text-xl">
            Use public figures to choose one question for the room: <span className="font-medium">{listeningBrief.question}</span>
          </p>
          <p className="mt-4 max-w-3xl text-sm leading-6 text-slate-600">
            The figures stay separate because they have different denominators, methods, and limits. Use them to choose what to ask next, then test the picture with residents and local partners.
          </p>
        </header>

        <section className="no-print mt-7 rounded-2xl border border-slate-300 bg-white p-5 shadow-sm sm:flex sm:items-end sm:justify-between sm:gap-6">
          <div>
            <label htmlFor="county-select" className="text-xs font-bold uppercase tracking-[0.14em] text-slate-500">Choose a real county</label>
            <p className="mt-1 text-sm text-slate-600">The URL updates so this brief can be shared and reopened.</p>
          </div>
          <select
            id="county-select"
            value={invalidFips === null ? county.fips : ''}
            onChange={(event) => selectCounty(event.target.value)}
            className="mt-4 w-full rounded-lg border border-slate-400 bg-white px-3 py-3 text-base font-semibold text-slate-900 outline-none focus:border-blue-700 focus:ring-2 focus:ring-blue-200 sm:mt-0 sm:max-w-sm"
          >
            <option value="" disabled>Choose a county</option>
            {listeningBrief.counties.map((item) => (
              <option key={item.fips} value={item.fips}>{item.name}, {item.state} · {item.fips}</option>
            ))}
          </select>
        </section>

        {invalidFips !== null ? (
          <section role="alert" className="mt-8 rounded-2xl border border-red-300 bg-red-50 p-6 text-red-950">
            <p className="text-xs font-bold uppercase tracking-[0.15em] text-red-700">County not available</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight">Choose a county from this public example slice.</h2>
            <p className="mt-3 max-w-2xl text-base leading-7">The county value “{invalidFips}” is not one of the pinned counties. No figures, export, or print handout were generated for it.</p>
          </section>
        ) : <>
        <section className="mt-8 grid gap-5 lg:grid-cols-[1.2fr_0.8fr]">
          <div className="rounded-2xl border border-[#e8c4ba] bg-[#fff2ed] p-6">
            <p className="text-xs font-bold uppercase tracking-[0.15em] text-[#a8321b]">Start here</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight text-slate-950">{guidance.localLead}</h2>
            <p className="mt-4 text-sm font-medium text-[#8e2a18]"><strong>First action:</strong> {firstAction}</p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-slate-950 p-6 text-white">
            <p className="text-xs font-bold uppercase tracking-[0.15em] text-slate-300">Selected place</p>
            <h2 className="mt-2 text-2xl font-semibold">{county.name}</h2>
            <p className="mt-1 text-sm text-slate-300">{county.state} · county FIPS {county.fips}</p>
            <dl className="mt-6 grid grid-cols-2 gap-4 text-sm">
              <div><dt className="text-slate-400">Population</dt><dd className="mt-1 text-lg font-semibold">{formatCount(county.acs.population)}</dd></div>
              <div><dt className="text-slate-400">Age 65+</dt><dd className="mt-1 text-lg font-semibold">{formatPercent(county.acs.age65PlusPct)}</dd></div>
              <div><dt className="text-slate-400">Below poverty</dt><dd className="mt-1 text-lg font-semibold">{formatPercent(county.acs.povertyPct)}</dd></div>
              <div><dt className="text-slate-400">No vehicle</dt><dd className="mt-1 text-lg font-semibold">{formatPercent(county.acs.noVehiclePct)}</dd></div>
            </dl>
          </div>
        </section>

        <section className="mt-10">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.15em] text-slate-500">Population context</p>
              <h2 className="mt-1 text-2xl font-semibold tracking-tight">ACS context</h2>
            </div>
            <EvidenceBadge type="estimate" />
          </div>
          <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-600">Survey estimates from the 2020–2024 ACS 5-year profile and subject tables. They describe population context; they do not tell us what a listening session will hear.</p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {[
              ['Population', formatCount(county.acs.population)],
              ['Age 65+', formatPercent(county.acs.age65PlusPct)],
              ['Below poverty', formatPercent(county.acs.povertyPct)],
              ['No vehicle', formatPercent(county.acs.noVehiclePct)],
              ['Uninsured, ages 19–64', formatPercent(county.acs.uninsured19to64Pct)],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                <p className="text-xs text-slate-500">{label}</p>
                <p className="mt-2 text-xl font-semibold text-slate-950">{value}</p>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs leading-5 text-slate-500">Every ACS figure is a published estimate with sampling error. Variable codes are carried in the provenance section below.</p>
        </section>

        <section className="mt-10">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.15em] text-slate-500">Modeled access signals</p>
              <h2 className="mt-1 text-2xl font-semibold tracking-tight">Modeled signals to explore</h2>
            </div>
            <EvidenceBadge type="modeled" />
          </div>
          <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-600">CDC PLACES county estimates for 2023 in the 2025 release. These are modeled adult prevalence estimates with confidence intervals. They are not rankings, trends, individual records, or proof of local experience.</p>
          <div className="mt-4 grid gap-4 md:grid-cols-3">
            {MEASURE_IDS.map((measureId) => <PlaceMeasureCard key={measureId} measure={getPlacesMeasure(county, measureId)} />)}
          </div>
          <p className="mt-3 text-xs leading-5 text-slate-500">A missing PLACES row is shown as “Not published,” never as zero. The pinned slice keeps the measure, grain, estimate type, and missingness visible.</p>
        </section>

        <section className="mt-10">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.15em] text-slate-500">Listed service sites</p>
              <h2 className="mt-1 text-2xl font-semibold tracking-tight">Listed care sites</h2>
            </div>
            <EvidenceBadge type="listed" />
          </div>
          <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:flex sm:items-center sm:justify-between sm:gap-8">
            <div>
              <p className="text-4xl font-semibold tracking-tight text-slate-950">{formatCount(county.hrsa.activeSiteRecords)}</p>
              <p className="mt-1 text-sm font-medium text-slate-700">active HRSA service-delivery site records listed for {county.name}</p>
            </div>
            <p className="mt-4 max-w-xl text-sm leading-6 text-slate-600 sm:mt-0">A site count is not a measure of capacity, appointment availability, travel time, quality, or access. HRSA’s file is a list of sites assigned to this county by FIPS, refreshed daily.</p>
          </div>
        </section>

        <section className="mt-10">
          <div className="flex items-end justify-between gap-3">
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.15em] text-slate-500">Comparison context</p>
              <h2 className="mt-1 text-2xl font-semibold tracking-tight">Same measures, three real counties</h2>
            </div>
          </div>
          <p className="mt-2 text-sm leading-6 text-slate-600">Use this table to choose what to ask next, not to rank communities. The measures have different denominators and model uncertainty, and missing values stay missing.</p>
          <div className="mt-4 overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
            <table className="min-w-[760px] w-full border-collapse text-left text-sm">
              <caption className="sr-only">PLACES modeled measures and HRSA listed site records for three counties</caption>
              <thead className="bg-slate-100 text-xs uppercase tracking-wide text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">County</th>
                  <th className="px-4 py-3 font-semibold">Uninsured 18–64</th>
                  <th className="px-4 py-3 font-semibold">Unreliable transportation</th>
                  <th className="px-4 py-3 font-semibold">Food insecurity</th>
                  <th className="px-4 py-3 font-semibold">HRSA site records</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {listeningBrief.counties.map((item) => (
                  <tr key={item.fips} className={item.fips === county.fips ? 'bg-[#fff7f3]' : undefined}>
                    <th scope="row" className="px-4 py-4 font-semibold text-slate-900">{item.name}<span className="block text-xs font-normal text-slate-500">{item.state}</span></th>
                    <td className="px-4 py-4 text-slate-700">{formatComparisonValue(getPlacesMeasure(item, 'ACCESS2'))}</td>
                    <td className="px-4 py-4 text-slate-700">{formatComparisonValue(getPlacesMeasure(item, 'LACKTRPT'))}</td>
                    <td className="px-4 py-4 text-slate-700">{formatComparisonValue(getPlacesMeasure(item, 'FOODINSECU'))}</td>
                    <td className="px-4 py-4 text-slate-700">{formatCount(item.hrsa.activeSiteRecords)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mt-10 rounded-2xl border border-slate-300 bg-white p-6 shadow-sm">
          <p className="text-xs font-bold uppercase tracking-[0.15em] text-slate-500">Questions for the room</p>
          <h2 className="mt-1 text-2xl font-semibold tracking-tight">Questions to ask locally</h2>
          <ul className="mt-4 grid gap-3 text-base leading-7 text-slate-800 sm:grid-cols-3">
            {guidance.localQuestions.map((question) => <li key={question} className="rounded-xl bg-slate-100 p-4">{question}</li>)}
          </ul>
        </section>

        <section className="no-print mt-8 rounded-2xl border border-slate-300 bg-slate-900 p-5 text-white sm:flex sm:items-center sm:justify-between sm:gap-6">
          <div>
            <p className="text-sm font-semibold">Take this into a meeting</p>
            <p className="mt-1 text-sm text-slate-300">Copy, download, or print the same deterministic brief and citations.</p>
          </div>
          <div className="mt-4 flex flex-wrap gap-2 sm:mt-0">
            <button type="button" onClick={copyBrief} className="rounded-lg bg-white px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-slate-200">Copy text</button>
            <button type="button" onClick={exportBrief} className="rounded-lg border border-slate-500 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800">Export .txt</button>
            <button type="button" onClick={printBrief} className="rounded-lg border border-slate-500 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800">Print</button>
          </div>
        </section>
        {notice ? <p role="status" className="no-print mt-3 text-right text-sm text-slate-600">{notice}</p> : null}

        <section className="mt-10 border-t border-slate-300 pt-6 text-sm leading-6 text-slate-600">
          <details>
            <summary className="cursor-pointer font-semibold text-slate-900">Data provenance, limits, and refresh instructions</summary>
            <div className="mt-4 grid gap-5 lg:grid-cols-3">
              <div>
                <h3 className="font-semibold text-slate-900">ACS</h3>
                <p className="mt-1">{listeningBrief.sources.acs.label}; county grain; published survey estimates.</p>
                <p className="mt-1">Retrieved {listeningBrief.sources.acs.retrievedOn}.</p>
                <p className="mt-1">Variables: {Object.values(county.acs.variableCodes).join(', ')}.</p>
                <p className="mt-2"><SourceLink href={listeningBrief.sources.acs.url}>API endpoint</SourceLink> · <SourceLink href={listeningBrief.sources.acs.snapshotUrl!}>committed snapshot</SourceLink></p>
              </div>
              <div>
                <h3 className="font-semibold text-slate-900">CDC PLACES</h3>
                <p className="mt-1">{listeningBrief.sources.places.label}; {listeningBrief.sources.places.year} data; county grain; crude prevalence with 95% intervals.</p>
                <p className="mt-1">Retrieved {listeningBrief.sources.places.retrievedOn}.</p>
                <p className="mt-1">No rankings, trends, invalid aggregation, or person-level inference.</p>
                <p className="mt-2"><SourceLink href={listeningBrief.sources.places.landingUrl!}>dataset page</SourceLink> · <SourceLink href="https://www.cdc.gov/places/faqs/">CDC FAQ</SourceLink></p>
              </div>
              <div>
                <h3 className="font-semibold text-slate-900">HRSA</h3>
                <p className="mt-1">{listeningBrief.sources.hrsa.label}; {listeningBrief.sources.hrsa.release}; FIPS-assigned service-delivery site records.</p>
                <p className="mt-1">Retrieved {listeningBrief.sources.hrsa.retrievedOn}.</p>
                <p className="mt-1">Daily changes require a fresh download and regenerated manifest before refresh.</p>
                <p className="mt-2"><SourceLink href={listeningBrief.sources.hrsa.url}>CSV download</SourceLink> · <SourceLink href={listeningBrief.sources.hrsa.landingUrl!}>catalog entry</SourceLink></p>
              </div>
            </div>
            <p className="mt-5 rounded-lg bg-amber-50 p-4 text-amber-950"><strong>Refresh safely:</strong> retrieve the three official sources, pin the retrieval date and release, normalize only the selected county rows, validate FIPS and expected grain, preserve missing rows as missing, rebuild in a fresh temporary DuckDB, then regenerate page/export/MCP outputs. Never refresh the live DuckDB from this page.</p>
          </details>
        </section>

        <p className="mt-8 pb-8 text-xs leading-5 text-slate-500">This is a public-data prompt for conversation. It does not represent community input, clinical advice, regulatory compliance, or a recommendation to fund a specific intervention.</p>
        </>}
        {invalidFips === null ? <PrintHandout county={county} guidance={guidance} /> : null}
      </div>
    </main>
  );
}
