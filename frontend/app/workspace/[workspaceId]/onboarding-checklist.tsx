import { Card } from '@/components/ui/card';
import { SectionHeader } from '@/components/ui/section';
import { LinkButton } from '@/components/ui/link-button';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import { CheckIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';
import type { OnboardingState, StepState } from '@/lib/onboarding';

const STEP_TITLES = {
  connect: 'Connect your store',
  import: 'Import your store data',
  verify: 'Verify',
} as const;

const stateBadge: Record<StepState, { tone: BadgeTone; label: string }> = {
  done: { tone: 'success', label: 'Done' },
  current: { tone: 'accent', label: 'Next' },
  in_progress: { tone: 'info', label: 'In progress' },
  error: { tone: 'danger', label: 'Needs attention' },
  pending: { tone: 'neutral', label: 'Waiting' },
};

/**
 * First-run checklist (MVP WP5 "Guided commerce onboarding v1"). Rendered from `deriveOnboarding` on every page load,
 * so it resumes wherever the merchant left off. Owners/admins get the action; other members are told who can act.
 * Shown until onboarding is complete; afterwards only the optional next steps remain (never required).
 */
export function OnboardingChecklist({
  workspaceId,
  state,
  canManage,
}: {
  workspaceId: string;
  state: OnboardingState;
  canManage: boolean;
}) {
  const integrationsHref = `/workspace/${workspaceId}/integrations`;

  if (state.complete) {
    if (state.websiteTrackingConnected) return null;
    return (
      <Card className="p-5" aria-label="Optional next steps">
        <SectionHeader title="Optional next steps" />
        <p className="mt-2 flex items-center gap-1.5 text-[13px] font-medium text-success">
          <CheckIcon aria-hidden className="h-3.5 w-3.5" /> Store setup complete. {state.steps[1]?.detail}
        </p>
        <p className="mt-2 text-[13px] text-muted-foreground">
          You can also add BRAYN&apos;s website tracking to include storefront
          browsing in customer intelligence. It is optional. Checkout-provider setup (FlexyPe) is coming soon.
        </p>
        {canManage && (
          <div className="mt-3">
            <LinkButton href={integrationsHref} variant="secondary" size="sm">
              Set up website tracking
            </LinkButton>
          </div>
        )}
      </Card>
    );
  }

  const current = state.steps.find((step) => step.state !== 'done' && step.state !== 'pending');
  const doneCount = state.steps.filter((step) => step.state === 'done').length;
  const choosingPlatform = state.commerceProvider === null;
  return (
    <Card className="p-5" aria-label="Get started">
      <SectionHeader
        title="Get started with BRAYN"
        count={`${doneCount} of ${state.steps.length} done`}
      />
      <div
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={0}
        aria-valuemax={state.steps.length}
        aria-valuenow={doneCount}
        className="mt-3 h-1.5 overflow-hidden rounded-full bg-subtle"
      >
        <div className="h-full rounded-full bg-success transition-[width]" style={{ width: `${(doneCount / state.steps.length) * 100}%` }} />
      </div>
      <p className="mt-1 text-[13px] text-muted-foreground">
        Connect your commerce store so BRAYN can build customer intelligence. Shopify is supported
        today; WooCommerce is coming soon.
      </p>
      {choosingPlatform && (
        <div className="mt-4 grid gap-3 sm:grid-cols-2" role="group" aria-label="Commerce platform">
          <div className="rounded-lg border border-border-strong bg-surface p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[13px] font-semibold text-foreground">Shopify</p>
              <StatusBadge tone="success">Supported</StatusBadge>
            </div>
            <p className="mt-1 text-[13px] text-muted-foreground">
              Connect with your store&apos;s .myshopify.com address and approve access on Shopify.
            </p>
          </div>
          <div aria-disabled="true" className="rounded-lg border border-dashed border-border bg-subtle/50 p-3 opacity-80">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[13px] font-semibold text-foreground">WooCommerce</p>
              <StatusBadge tone="neutral">Coming soon</StatusBadge>
            </div>
            <p className="mt-1 text-[13px] text-muted-foreground">Not available to connect yet.</p>
          </div>
        </div>
      )}
      <ol className="mt-4 space-y-3">
        {state.steps.map((step, index) => {
          const badge = stateBadge[step.state];
          return (
            <li key={step.key} className="flex items-start gap-3">
              <span
                aria-hidden
                className={cn(
                  'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ring-1 ring-inset',
                  step.state === 'done'
                    ? 'bg-success/10 text-success ring-success/20'
                    : 'bg-subtle text-foreground/70 ring-border',
                )}
              >
                {step.state === 'done' ? <CheckIcon className="h-3 w-3" /> : index + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[13px] font-medium text-foreground">{STEP_TITLES[step.key]}</p>
                  <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                </div>
                <p
                  className={cn(
                    'text-[13px]',
                    step.state === 'error' ? 'text-danger' : 'text-muted-foreground',
                  )}
                >
                  {step.detail}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
      {current && choosingPlatform && canManage && (
        <ul className="mt-4 list-disc space-y-1 pl-5 text-[13px] text-muted-foreground">
          <li>Have your store&apos;s .myshopify.com address ready.</li>
          <li>You approve access on Shopify, then return here.</li>
          <li>The first import runs next. It continues if you leave, and this guide shows its progress when you return.</li>
        </ul>
      )}
      {current && (
        <div className="mt-4">
          {canManage ? (
            <LinkButton href={integrationsHref} size="sm">
              {current.key === 'connect' && current.state === 'current'
                ? 'Connect Shopify'
                : current.key === 'import' && current.state !== 'in_progress'
                  ? 'Go to import'
                  : 'Open integrations'}
            </LinkButton>
          ) : (
            <p className="text-[13px] text-muted-foreground">
              Ask a workspace owner or admin to complete setup.
            </p>
          )}
        </div>
      )}
      <div className="mt-5 border-t border-border pt-4" aria-label="Optional setup">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Optional, any time</p>
        <ul className="mt-2 space-y-2 text-[13px]">
          <li className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-foreground">Website tracking</span>
            <StatusBadge tone={state.websiteTrackingConnected ? 'success' : 'neutral'}>
              {state.websiteTrackingConnected ? 'Connected' : 'Not set up'}
            </StatusBadge>
          </li>
          <li className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-foreground">Checkout provider (FlexyPe)</span>
            <StatusBadge tone="neutral">Coming soon</StatusBadge>
          </li>
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">Neither is needed to get started. Website tracking is set up on Integrations once your store is connected.</p>
      </div>
    </Card>
  );
}
