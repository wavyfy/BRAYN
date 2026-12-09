import { apiFetch, ApiError } from '@/lib/api';
import { ApiErrorState } from '@/components/api-error-state';
import { Card } from '@/components/ui/card';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { SectionHeader } from '@/components/ui/section';
import { ThemeToggle } from '@/components/theme';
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

  return (
    <main>
      <PageHeader title="Settings" description={workspace.name} />

      <PageBody className="space-y-8">
        <section className="space-y-4">
          <SectionHeader title="General" description="Name and identity of this workspace." />
          <Card className="divide-y divide-border">
            {canManage && (
              <div className="px-4 py-4">
                <RenameWorkspaceForm workspaceId={workspace.id} currentName={workspace.name} />
              </div>
            )}
            <dl className="grid grid-cols-1 gap-4 px-4 py-4 text-[13px] sm:grid-cols-3">
              {!canManage && (
                <div className="min-w-0">
                  <dt className="text-xs text-muted-foreground">Name</dt>
                  <dd className="mt-1 truncate text-foreground">{workspace.name}</dd>
                </div>
              )}
              <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">Workspace ID</dt>
                <dd
                  className="mt-1 truncate font-mono text-xs text-foreground/80"
                  title={workspace.id}
                >
                  {workspace.id}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Created</dt>
                <dd className="mt-1 text-foreground">{formatDate(workspace.createdAt)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Your role</dt>
                <dd className="mt-1 capitalize text-foreground">{role ?? '—'}</dd>
              </div>
            </dl>
          </Card>
        </section>

        <section className="space-y-4">
          <SectionHeader
            title="Appearance"
            description="Light, dark, or follow your device. Saved in this browser only."
          />
          <Card className="px-4 py-4">
            <ThemeToggle className="max-w-xs" />
          </Card>
        </section>

        <section className="space-y-4">
          <SectionHeader
            title="Team"
            description={
              canManage
                ? 'Change roles, remove members or transfer ownership. Only an owner can grant or change ownership.'
                : 'Who has access to this workspace.'
            }
          />
          <MembersCard
            workspaceId={workspace.id}
            members={members}
            currentUserId={currentUser.id}
            callerRole={role}
          />
        </section>
      </PageBody>
    </main>
  );
}
