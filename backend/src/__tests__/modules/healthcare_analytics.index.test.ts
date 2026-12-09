import { HealthcareAnalyticsModule } from '../../modules/healthcare_analytics';

describe('HealthcareAnalyticsModule - no fabricated data', () => {
  it('never returns the old hardcoded Miami-Dade/Broward/Palm Beach rows for a general demographics query', async () => {
    const module = new HealthcareAnalyticsModule();

    const result = await module.executeQuery({
      naturalLanguageQuery: 'Show me counties in Wyoming',
      translatedPattern: {
        intent: 'demographics',
        entities: { geography: ['Wyoming'], metrics: [] },
        sqlPattern: 'SELECT * FROM county_data',
        parameters: {},
      },
      parameters: {},
    });

    // The query asked about Wyoming; the module has no real data source for
    // general demographics queries yet, so it must fail honestly rather than
    // silently return fabricated Florida county rows labeled as real data.
    expect(result.success).toBe(false);
    expect(result.data).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('Miami-Dade');
  });
});
