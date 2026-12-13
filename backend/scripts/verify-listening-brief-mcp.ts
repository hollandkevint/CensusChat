/**
 * Actual MCP client smoke test for the public listening brief tool.
 *
 * The spawned server only needs an existing DuckDB path for its preflight. The
 * tool itself is read-only over the pinned public JSON slice and never opens
 * that database.
 *
 * Usage:
 *   npx ts-node scripts/verify-listening-brief-mcp.ts
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DuckDBInstance } from '@duckdb/node-api';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

async function main(): Promise<void> {
  const backendDir = path.resolve(__dirname, '..');
  const tempDir = mkdtempSync(path.join(tmpdir(), 'censuschat-listening-brief-mcp-'));
  const dbPath = path.join(tempDir, 'empty.duckdb');
  const instance = await DuckDBInstance.create(dbPath);
  instance.closeSync();

  const client = new Client({ name: 'listening-brief-smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: path.join(backendDir, 'node_modules', '.bin', 'ts-node'),
    args: [path.join(backendDir, 'src', 'mcp', 'stdioServer.ts')],
    cwd: backendDir,
    env: { ...process.env, DUCKDB_PATH: dbPath } as Record<string, string>,
  });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    if (!tools.some((tool) => tool.name === 'get_listening_brief')) {
      throw new Error('get_listening_brief was not advertised by tools/list');
    }

    const result = await client.callTool({ name: 'get_listening_brief', arguments: { countyFips: '06037' } });
    const payload = JSON.parse(textOf(result)) as {
      schemaVersion?: string;
      county?: { fips?: string };
      sources?: Record<string, unknown>;
      evidence?: { places?: unknown[]; hrsa?: { activeSiteRecords?: number } };
    };
    if (payload.schemaVersion !== 'censuschat/listening-brief/v1') throw new Error('Unexpected schema version');
    if (payload.county?.fips !== '06037') throw new Error('Unexpected county in MCP payload');
    if (!payload.sources?.acs || !payload.sources?.places || !payload.sources?.hrsa) throw new Error('Source citations missing');
    if (payload.evidence?.places?.length !== 3 || payload.evidence.hrsa?.activeSiteRecords !== 829) throw new Error('Evidence parity check failed');

    const invalid = await client.callTool({ name: 'get_listening_brief', arguments: { countyFips: '99999' } });
    if (!(invalid as { isError?: boolean }).isError) throw new Error('Unknown FIPS was not rejected');

    console.log(JSON.stringify({ ok: true, tool: 'get_listening_brief', countyFips: '06037', sources: ['acs', 'places', 'hrsa'], validation: 'unknown FIPS rejected' }, null, 2));
  } finally {
    await client.close().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
