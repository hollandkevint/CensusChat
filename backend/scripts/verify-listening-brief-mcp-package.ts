/**
 * Smoke-test the compiled MCP server from an empty working directory. This
 * proves the packaged tool loads its bundled data without a frontend checkout.
 *
 * Usage: npm run build && npm run smoke:listening-brief-package
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DuckDBInstance } from '@duckdb/node-api';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

async function main(): Promise<void> {
  const backendDir = path.resolve(__dirname, '..');
  const serverPath = path.join(backendDir, 'dist', 'mcp', 'stdioServer.js');
  const dataPath = path.join(backendDir, 'dist', 'mcp', 'data', 'listening-brief.json');
  if (!existsSync(serverPath) || !existsSync(dataPath)) throw new Error('Compiled MCP server or bundled listening data is missing; run npm run build first');

  const tempDir = mkdtempSync(path.join(tmpdir(), 'censuschat-listening-brief-package-'));
  const dbPath = path.join(tempDir, 'empty.duckdb');
  const auditDir = path.join(tempDir, 'audit');
  const instance = await DuckDBInstance.create(dbPath);
  instance.closeSync();

  const client = new Client({ name: 'listening-brief-package-smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: tempDir,
    env: { ...process.env, DUCKDB_PATH: dbPath, AUDIT_LOG_DIR: auditDir } as Record<string, string>,
  });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    if (!tools.some((tool) => tool.name === 'get_listening_brief')) throw new Error('Packaged server did not advertise get_listening_brief');

    for (const countyFips of ['06037', '17031']) {
      const result = await client.callTool({ name: 'get_listening_brief', arguments: { countyFips } });
      if ((result as { isError?: boolean }).isError) throw new Error(`Packaged MCP rejected supported FIPS ${countyFips}`);
      const payload = JSON.parse(textOf(result)) as {
        county?: { fips?: string };
        localLead?: string;
        firstAction?: string;
        evidence?: { places?: unknown[]; hrsa?: { activeSiteRecords?: number } };
      };
      if (payload.county?.fips !== countyFips || !payload.localLead || !payload.firstAction) throw new Error(`Packaged MCP parity failed for ${countyFips}`);
      if (payload.evidence?.places?.length !== 3 || typeof payload.evidence.hrsa?.activeSiteRecords !== 'number') throw new Error(`Packaged MCP evidence failed for ${countyFips}`);
    }

    const invalid = await client.callTool({ name: 'get_listening_brief', arguments: { countyFips: '99999' } });
    if (!(invalid as { isError?: boolean }).isError) throw new Error('Packaged MCP did not reject unsupported FIPS');
    console.log(JSON.stringify({ ok: true, packaged: true, cwd: tempDir, supported: ['06037', '17031'], unsupported: '99999 rejected' }, null, 2));
  } finally {
    await client.close().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
