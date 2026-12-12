import * as fs from 'fs';
import * as path from 'path';

/**
 * Tripwire: answers must come from the user's question and the database.
 * These checks fail if hardcoded county rows or string-built SQL come back
 * into the code that serves query results.
 */
const SRC = path.resolve(__dirname, '../..');
const SERVING_DIRS = ['modules', 'routes', 'services'];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : [];
  });
}

describe('No substitute data in the serving path', () => {
  const files = SERVING_DIRS.flatMap((d) => sourceFiles(path.join(SRC, d)));

  it('scans the serving directories', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('has no hardcoded county rows', () => {
    // A literal like { county: 'Miami-Dade', ... } is a fabricated result row.
    const rowLiteral = /\bcounty(_name)?\s*:\s*['"][A-Z]/;
    const offenders = files.filter((f) => rowLiteral.test(fs.readFileSync(f, 'utf8')));
    expect(offenders.map((f) => path.relative(SRC, f))).toEqual([]);
  });

  it('builds no SQL by string interpolation in the query route', () => {
    const route = fs.readFileSync(path.join(SRC, 'routes/query.routes.ts'), 'utf8');
    const templates = route.match(/`[^`]*`/g) ?? [];
    const interpolatedSql = templates.filter(
      (t) => /\b(SELECT|FROM|WHERE)\b/i.test(t) && t.includes('${')
    );
    expect(interpolatedSql).toEqual([]);
  });
});
