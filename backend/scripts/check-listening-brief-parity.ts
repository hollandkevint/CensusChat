/**
 * Ensure the frontend and packaged-backend copies of the pinned public slice
 * are byte-for-byte identical. The MCP server must not depend on a frontend
 * checkout at runtime.
 */

import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';

const frontendPath = path.resolve(__dirname, '../../frontend/src/data/listening-brief.json');
const backendPath = path.resolve(__dirname, '../src/mcp/data/listening-brief.json');

function main(): void {
  const frontend = readFileSync(frontendPath);
  const backend = readFileSync(backendPath);
  if (!frontend.equals(backend)) {
    throw new Error(`Listening brief source parity failed: ${frontendPath} and ${backendPath} differ`);
  }

  const data = JSON.parse(backend.toString('utf8')) as {
    schemaVersion?: string;
    canonicalSha256?: string;
    counties?: unknown[];
    guidance?: Record<string, unknown>;
  };
  if (data.schemaVersion !== 'censuschat/listening-brief/v1') throw new Error('Unexpected listening brief schema');
  if (!data.canonicalSha256 || !data.counties?.length || !data.guidance) throw new Error('Incomplete listening brief manifest');

  console.log(JSON.stringify({
    ok: true,
    byteParity: true,
    sha256: createHash('sha256').update(backend).digest('hex'),
    counties: data.counties.length,
    guidance: Object.keys(data.guidance).length,
  }, null, 2));
}

try {
  main();
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
