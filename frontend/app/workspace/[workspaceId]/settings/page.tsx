import { apiFetch, ApiError } from '@/lib/api';
import { ApiErrorState } from '@/components/api-error-state';
import { Card } from '@/components/ui/card';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { SectionGroup } from '@/components/ui/section';
import { StatusBadge } from '@/components/ui/status-badge';
import { ThemeToggle } from '@/components/theme';
import { Avatar } from '@/components/ui/avatar';
import { AskIcon, CustomersIcon, MoonIcon, SettingsIcon } from '@/components/ui/icons';
import { loadAiProviderStatus } from '@/lib/ai-provider-status';
import { byokUiEnabled } from '@/lib/byok-ui';
import { AiProviderSettings } from './ai-provider-settings';
import { billingUiEnabled, loadBillingView } from '@/lib/billing';
import { BillingOverview } from './billing-overview';
import { formatDate } from '@/lib/format';
import { RenameWorkspaceForm } from '../rename-workspace-form';
import { MembersCard, type Membership } from '../members-card';

type Workspace = { id: string; name: string; createdAt: string };
type WorkspaceSummary = { id: string; name: string; role: string };

/**
 * Workspace settings: general details, this browser's appearance, and the team. Every member can open it (the member
 * list and appearance are not role-gated); renaming and member management are offered only to owners and admins, and
 * the backend enforces the same rules.
 */
export default async function SettingsPage(props: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await props.params;
  let workspace: Workspace,
    memberships: WorkspaceSummary[],
    members: Membership[],
    currentUser: { id: string };
  try {
    [workspace, memberships, members, currentUser] = await Promise.all([
      apiFetch(`/api/v1/workspaces/${workspaceId}`),
      apiFetch('/api/v1/users/me/workspaces'),
      apiFetch(`/api/v1/workspaces/${workspaceId}/members`),
      apiFetch('/api/v1/users/me'),
    ]);
  } catch (error) {
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref="/" />;
    }
    throw error;
  }
  const role = memberships.find((membership) => membership.id === workspace.id)?.role;
  const canManage = role === 'owner' || role === 'admin';
  const byok = byokUiEnabled();
  const aiStatus = byok ? await loadAiProviderStatus(workspaceId) : null;
  const billing = billingUiEnabled() && role === 'owner' ? await loadBillingView(workspace.id) : null;

  return (
    <main>
      <PageHeader title="Settings" description={workspace.name} />

      <PageBody>
        <div>
          <div className="min-w-0 space-y-8">
            <SectionGroup id="general" icon={<SettingsIcon />} title="General" description="Name and identity of this workspace.">
              <Card className="divide-y divide-border">
                <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar name={workspace.name} size="lg" />
                    <p className="min-w-0 font-display text-[22px] font-medium leading-7 text-foreground [overflow-wrap:anywhere]">{workspace.name}</p>
                  </div>
                  {role && (
                    <StatusBadge tone="accent" className="capitalize">
                      {role}
                    </StatusBadge>
                  )}
                </div>
                {canManage && (
                  <div className="px-5 py-4">
                    <RenameWorkspaceForm workspaceId={workspace.id} currentName={workspace.name} />
                  </div>
                )}
                <dl className="grid grid-cols-1 gap-4 px-5 py-4 text-[13px] sm:grid-cols-2">
                  {!canManage && (
                    <div className="min-w-0">
                      <dt className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">Name</dt>
                      <dd className="mt-1 truncate text-foreground">{workspace.name}</dd>
                    </div>
                  )}
                  <div className="min-w-0">
                    <dt className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">Workspace ID</dt>
                    <dd className="mt-1 select-all break-all font-mono text-xs text-foreground/80">{workspace.id}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">Your user ID</dt>
                    <dd className="mt-1 select-all break-all font-mono text-xs text-foreground/80">{currentUser.id}</dd>
                    <dd className="mt-1 text-xs leading-4 text-muted-foreground">Give this to an owner or admin to be added to their workspace.</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">Created</dt>
                    <dd className="mt-1 text-foreground">{formatDate(workspace.createdAt)}</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">Your role</dt>
                    <dd className="mt-1 capitalize text-foreground">{role ?? '—'}</dd>
                  </div>
                </dl>
              </Card>
            </SectionGroup>

            {byok && (
            <SectionGroup
              id="ai-provider"
              className="border-t border-border pt-8"
              icon={<AskIcon />}
              title="AI provider"
              description="BRAYN uses this workspace's own OpenAI API key for Ask BRAYN, customer summaries and AI agents. AI features stay off until a working key is saved."
            >
              <AiProviderSettings workspaceId={workspace.id} status={aiStatus} canManage={canManage} />
            </SectionGroup>
            )}

            {billingUiEnabled() && (
              <SectionGroup
                id="billing"
                className="border-t border-border pt-8"
                icon={<SettingsIcon />}
                title="Plan and billing"
                description="Your subscription and billing details."
              >
                <BillingOverview workspaceId={workspace.id} view={billing} />
              </SectionGroup>
            )}

            <SectionGroup id="appearance" className="border-t border-border pt-8" icon={<MoonIcon />} title="Appearance" description="Light, dark, or follow your device. Saved in this browser only.">
              <Card className="px-5 py-4">
                <ThemeToggle showLabels className="max-w-sm" />
              </Card>
            </SectionGroup>

            <SectionGroup
              id="team"
              className="border-t border-border pt-8"
              icon={<CustomersIcon />}
              title="Team"
              description={
                canManage
                  ? 'Change roles, remove members or transfer ownership. Only an owner can grant or change ownership.'
                  : 'Who has access to this workspace.'
              }
            >
              <MembersCard workspaceId={workspace.id} members={members} currentUserId={currentUser.id} callerRole={role} />
            </SectionGroup>
          </div>
        </div>
      </PageBody>
    </main>
  );
}
