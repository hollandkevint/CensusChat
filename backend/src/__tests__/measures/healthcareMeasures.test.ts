import {
  HEALTHCARE_MEASURES,
  measuresUsed,
  renderMeasuresForPrompt,
} from '../../measures/healthcareMeasures';
import { censusChatSecurityPolicy } from '../../validation/sqlSecurityPolicies';
import { SQL_SYSTEM_PROMPT } from '../../services/anthropicService';

describe('Healthcare measure registry', () => {
  it('has unique ids', () => {
    const ids = HEALTHCARE_MEASURES.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(HEALTHCARE_MEASURES.map((m) => [m.id, m] as const))(
    '%s reads only columns the SQL validator allows',
    (_id, measure) => {
      const allowed = censusChatSecurityPolicy.allowedColumns[measure.table];
      expect(measure.columns.filter((c) => !allowed.includes(c))).toEqual([]);
    }
  );

  it('drives the SQL system prompt', () => {
    expect(SQL_SYSTEM_PROMPT).toContain(renderMeasuresForPrompt());
    // The old prose claimed 65+ counts were "actual counts, NOT estimates" of Medicare eligibility.
    expect(SQL_SYSTEM_PROMPT).not.toContain('NOT estimates');
  });

  it('says that 65+ is not Medicare enrollment', () => {
    const medicare = HEALTHCARE_MEASURES.find((m) => m.id === 'medicare_eligible');
    expect(medicare?.caveat).toMatch(/not an enrollment count/);
  });

  it('matches a measure only when the question names it and the SQL computes it', () => {
    const sql = 'SELECT county_name, SUM(age_65_plus) FROM block_group_data_expanded GROUP BY 1';
    expect(measuresUsed('Medicare eligible seniors in Tampa', sql).map((m) => m.id)).toEqual(
      expect.arrayContaining(['medicare_eligible', 'senior_care'])
    );
    expect(measuresUsed('Medicare eligible seniors in Tampa', 'SELECT population FROM county_data')).toEqual([]);
    expect(measuresUsed('population of Ohio', sql)).toEqual([]);
  });
});
