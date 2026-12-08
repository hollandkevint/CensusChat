/**
 * Healthcare measures, each defined once.
 *
 * A healthcare buyer will ask what "Medicare eligible" means before trusting a
 * number. This registry is the single answer: the prompt is generated from it,
 * the answer receipt cites it, and tests check every column against the SQL
 * validator's allowlist. Change a definition here, not in prompt prose.
 */

export interface HealthcareMeasure {
  id: string;
  name: string;
  /** Words in a question that refer to this measure (lowercase). */
  aliases: string[];
  /** Plain-language definition shown to the reader. */
  definition: string;
  /** How the model should compute it. */
  howToQuery: string;
  table: 'block_group_data_expanded';
  /** Columns the measure reads; each must be on the validator allowlist. */
  columns: string[];
  /** What the number is not. Shown on every answer that uses the measure. */
  caveat?: string;
}

export const HEALTHCARE_MEASURES: HealthcareMeasure[] = [
  {
    id: 'medicare_eligible',
    name: 'Medicare eligible',
    aliases: ['medicare eligible', 'medicare-eligible', 'medicare eligibility', 'medicare population'],
    definition: 'Residents aged 65 and over (ACS count).',
    howToQuery: 'SUM(age_65_plus)',
    table: 'block_group_data_expanded',
    columns: ['age_65_plus'],
    caveat:
      'Medicare eligibility is estimated from the age 65+ population. It is not an enrollment count, and it leaves out people under 65 who qualify through disability or ESRD.',
  },
  {
    id: 'medicare_advantage_market',
    name: 'Medicare Advantage market (potential)',
    aliases: ['medicare advantage', 'ma eligible', 'ma market'],
    definition:
      'The age 65+ population, optionally split by household income band. This is the potential market, not plan membership.',
    howToQuery: 'SUM(age_65_plus), with income band columns when the question asks about income',
    table: 'block_group_data_expanded',
    columns: ['age_65_plus', 'median_household_income'],
    caveat:
      'Medicare Advantage enrollment is not in this data. Questions about plan members or market share must be refused.',
  },
  {
    id: 'senior_care',
    name: 'Senior care population',
    aliases: ['senior care', 'assisted living', 'seniors', 'elderly'],
    definition: 'Residents aged 65+, with 75+ shown separately as the higher-need group.',
    howToQuery: 'SUM(age_65_plus) and SUM(age_75_plus)',
    table: 'block_group_data_expanded',
    columns: ['age_65_plus', 'age_75_plus'],
  },
  {
    id: 'pediatric',
    name: 'Pediatric population',
    aliases: ['pediatric', 'children', 'kids'],
    definition: 'Residents under 18 (under 5 plus ages 5-17).',
    howToQuery: 'SUM(under_5 + age_5_17)',
    table: 'block_group_data_expanded',
    columns: ['under_5', 'age_5_17'],
  },
  {
    id: 'uninsured_seniors',
    name: 'Uninsured seniors',
    aliases: ['uninsured seniors', 'uninsured 65', 'seniors without insurance'],
    definition: 'Residents aged 65+ with no health insurance (ACS count).',
    howToQuery: 'SUM(uninsured_65_plus)',
    table: 'block_group_data_expanded',
    columns: ['uninsured_65_plus'],
  },
  {
    id: 'vulnerable_population',
    name: 'Vulnerable population indicators',
    aliases: ['vulnerable', 'underserved', 'health equity'],
    definition: 'Areas with high poverty, uninsured and disability rates, reported as the three rates side by side.',
    howToQuery: 'poverty_rate, uninsured_rate and disability_rate, ordered or filtered by the rates',
    table: 'block_group_data_expanded',
    columns: ['poverty_rate', 'uninsured_rate', 'disability_rate'],
    caveat: 'There is no single composite score; the three rates are shown separately.',
  },
];

/** The "Healthcare measures" section of the SQL system prompt. */
export function renderMeasuresForPrompt(measures: HealthcareMeasure[] = HEALTHCARE_MEASURES): string {
  const lines = measures.map(
    (m) => `- "${m.name}" (${m.aliases.join(', ')}): ${m.definition} Query: ${m.howToQuery} from ${m.table}.` +
      (m.caveat ? ` Caveat: ${m.caveat}` : '')
  );
  return ['Healthcare measures (use these exact definitions):', ...lines].join('\n');
}

/** Measures a question asked about and the executed SQL actually computed. */
export function measuresUsed(question: string, sql: string): HealthcareMeasure[] {
  const q = question.toLowerCase();
  const s = sql.toLowerCase();
  return HEALTHCARE_MEASURES.filter(
    (m) =>
      m.aliases.some((alias) => q.includes(alias)) &&
      m.columns.some((column) => new RegExp(`\\b${column}\\b`).test(s))
  );
}
