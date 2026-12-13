import { SignalBand, SignalEyebrow, signalActionClass } from '@/components/ui/signal-band';
import { formatMoney } from '@/lib/money';
import { opportunityTypeLabel, type Recommendation, type RevenueOpportunity } from './revenue-opportunities';

const priorityRank = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** The single most important open opportunity for this customer, with the recommendation BRAYN already wrote for it (or the detector's own recommended action). Nothing is invented: no opportunity, no card. */
export function NextBestAction({
  opportunities,
  recommendations,
}: {
  opportunities: RevenueOpportunity[];
  recommendations: Recommendation[];
}) {
  const top = [...opportunities].sort(
    (a, b) => priorityRank[a.priority] - priorityRank[b.priority] || b.confidence - a.confidence,
  )[0];
  if (!top) return null;

  const recommendation = recommendations.find((r) => r.sourceOpportunityId === top.id && r.state === 'active');
  const text = recommendation?.text ?? top.recommendedAction;

  return (
    <SignalBand aria-labelledby="next-best-action-heading">
      <SignalEyebrow id="next-best-action-heading">Next best action</SignalEyebrow>
      <p className="mt-3 font-display text-[22px] font-normal leading-8 [overflow-wrap:anywhere]">{text}</p>
      <p className="mt-3 text-[13px] leading-5 text-ink-muted">
        {opportunityTypeLabel(top.type)} · <span className="capitalize">{top.priority}</span> priority · {Math.round(top.confidence)}% confidence
        {top.estimatedRevenue ? (
          <>
            {' · '}
            <span className="whitespace-nowrap">est. revenue {formatMoney(top.estimatedRevenue)}</span>
          </>
        ) : null}
      </p>
      <a href="#opportunities" className={`${signalActionClass} mt-4`}>
        See all opportunities
      </a>
    </SignalBand>
  );
}
