/**
 * A deliberately narrow, read-only MCP tool for the public listening brief.
 *
 * It reads the same pinned county slice used by the no-signup page. It does
 * not accept SQL, touch the live DuckDB, rank counties, or call a remote API.
 */

import { existsSync, readFileSync } from 'fs';
import path from 'path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

type BriefData = {
  schemaVersion: string;
  generatedOn: string;
  question: string;
  sources: Record<string, Record<string, unknown>>;
  counties: Array<{
    fips: string;
    name: string;
    state: string;
    acs: Record<string, unknown>;
    places: Array<Record<string, unknown>>;
    hrsa: Record<string, unknown>;
  }>;
};

const DATA_CANDIDATES = [
  path.resolve(__dirname, '../../../frontend/src/data/listening-brief.json'),
  path.resolve(process.cwd(), '../frontend/src/data/listening-brief.json'),
];

function loadBriefData(): BriefData {
  const dataPath = DATA_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!dataPath) throw new Error('Pinned listening-brief data is unavailable');
  return JSON.parse(readFileSync(dataPath, 'utf8')) as BriefData;
}

export function getListeningBriefPayload(countyFips: string): Record<string, unknown> {
  if (!/^\d{5}$/.test(countyFips)) throw new Error('countyFips must be exactly five digits');

  const data = loadBriefData();
  const county = data.counties.find((item) => item.fips === countyFips);
  if (!county) throw new Error('countyFips is not available in the pinned public slice');

  return {
    schemaVersion: data.schemaVersion,
    generatedOn: data.generatedOn,
    county: {
      fips: county.fips,
      name: county.name,
      state: county.state,
    },
    question: data.question,
    firstAction:
      'Ask participants how they get to care on a typical week and what happens when transportation, food, or coverage gets in the way. This evidence is a prompt for listening, not proof of what residents experience.',
    evidence: {
      acs: county.acs,
      places: county.places,
      hrsa: county.hrsa,
    },
    sources: data.sources,
    limits: [
      'ACS values are 5-year survey estimates and carry sampling error.',
      'PLACES values are modeled county adult prevalence estimates with confidence intervals; they are not rankings or trends.',
      'HRSA is a count of listed service-delivery site records, not provider capacity, appointment availability, travel time, quality, or access.',
      'A missing PLACES row is not zero and is not inferred.',
    ],
    localQuestions: [
      `What makes getting to care difficult in ${county.name} on a typical week?`,
      'Which populations or neighborhoods could this county-level picture miss?',
      'What would we need to hear from residents before choosing an intervention?',
    ],
  };
}

export function registerListeningBriefTool(server: McpServer): void {
  server.registerTool(
    'get_listening_brief',
    {
      title: 'Hospital listening brief',
      description:
        'Read-only source-linked hospital listening brief for one county FIPS. Uses only the pinned public ACS, CDC PLACES, and HRSA slice; accepts no SQL and never changes a database.',
      inputSchema: {
        countyFips: z.string().regex(/^\d{5}$/, 'countyFips must be exactly five digits').describe('Five-digit county FIPS from the published example slice'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ countyFips }) => {
      try {
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(getListeningBriefPayload(countyFips), null, 2) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: JSON.stringify({ error: error instanceof Error ? error.message : 'Unable to build listening brief' }) }],
        };
      }
    }
  );
}
