/**
 * A deliberately narrow, read-only MCP tool for the public listening brief.
 *
 * It reads the same pinned county slice used by the no-signup page. It does
 * not accept SQL, touch the live DuckDB, rank counties, or call a remote API.
 */

import { readFileSync } from 'fs';
import path from 'path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

type BriefData = {
  schemaVersion: string;
  generatedOn: string;
  question: string;
  sources: Record<string, Record<string, unknown>>;
  guidance: Record<string, {
    localLead: string;
    firstAction: string;
    leadMetric: string;
    localQuestions: string[];
  }>;
  counties: Array<{
    fips: string;
    name: string;
    state: string;
    acs: Record<string, unknown>;
    places: Array<Record<string, unknown>>;
    hrsa: Record<string, unknown>;
  }>;
};

const DATA_PATH = path.join(__dirname, 'data', 'listening-brief.json');

function loadBriefData(): BriefData {
  return JSON.parse(readFileSync(DATA_PATH, 'utf8')) as BriefData;
}

export function getListeningBriefPayload(countyFips: string): Record<string, unknown> {
  if (!/^\d{5}$/.test(countyFips)) throw new Error('countyFips must be exactly five digits');

  const data = loadBriefData();
  const county = data.counties.find((item) => item.fips === countyFips);
  if (!county) throw new Error('countyFips is not available in the pinned public slice');
  const guidance = data.guidance[countyFips];
  if (!guidance) throw new Error('countyFips has no pinned listening guidance');

  return {
    schemaVersion: data.schemaVersion,
    generatedOn: data.generatedOn,
    county: {
      fips: county.fips,
      name: county.name,
      state: county.state,
    },
    question: data.question,
    localLead: guidance.localLead,
    firstAction: guidance.firstAction,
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
    localQuestions: guidance.localQuestions,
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
