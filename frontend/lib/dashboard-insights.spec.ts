import { describe, expect, it } from 'vitest';
import { deriveInsights, integrationStatusSummary } from './dashboard-insights';

const base = {
  customersCount: 5,
  openOpportunities: { total: 0, byPriority: {} },
  activeRecommendationsCount: 0,
  integrations: [],
};
const label = (provider: string) => provider.toUpperCase();

describe('deriveInsights', () => {
  it('returns nothing when there is nothing to act on', () => {
    expect(deriveInsights(base, label)).toEqual([]);
  });

  it('orders integration errors, then urgent opportunities, then recommendations, using only API fields', () => {
    const insights = deriveInsights(
      {
        ...base,
        openOpportunities: { total: 9, byPriority: { critical: 1, high: 2, medium: 6 } },
        activeRecommendationsCount: 4,
        integrations: [
          { provider: 'shopify', status: 'error' },
          { provider: 'website_tracking', status: 'connected' },
        ],
      },
      label,
    );

    expect(insights.map((insight) => insight.id)).toEqual([
      'integration-shopify',
      'urgent-opportunities',
      'recommendations',
    ]);
    expect(insights[1]).toMatchObject({
      tone: 'danger',
      text: '3 urgent opportunities open (1 critical, 2 high).',
      target: 'customers',
    });
    expect(insights[2]!.text).toBe('4 recommendations ready to act on.');
    expect(insights[0]).toMatchObject({ tone: 'danger', target: 'integrations' });
  });

  it('uses warning tone and singular wording for a lone high-priority opportunity; medium/low are not "urgent"', () => {
    const only = deriveInsights(
      { ...base, openOpportunities: { total: 5, byPriority: { high: 1, low: 4 } } },
      label,
    );
    expect(only).toHaveLength(1);
    expect(only[0]).toMatchObject({ tone: 'warning', text: '1 urgent opportunity open (1 high).' });
    expect(
      deriveInsights(
        { ...base, openOpportunities: { total: 5, byPriority: { medium: 5 } } },
        label,
      ),
    ).toEqual([]);
  });
});

describe('integrationStatusSummary', () => {
  it('counts sources by their API status', () => {
    expect(
      integrationStatusSummary([
        { status: 'connected' },
        { status: 'connected' },
        { status: 'error' },
      ]),
    ).toBe('2 connected · 1 error');
    expect(integrationStatusSummary([])).toBe('');
  });
});
