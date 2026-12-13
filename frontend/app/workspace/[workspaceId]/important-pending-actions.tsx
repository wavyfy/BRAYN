import Link from 'next/link';
import { Block } from '@/components/ui/section';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorText } from '@/components/ui/alert';
import { RetryButton } from '@/components/retry-button';
import { PriorityBadge, type Priority } from '@/components/ui/priority-badge';
import { formatDateTime, formatRelative } from '@/lib/format';
import { opportunityTypeLabel } from './customers/[canonicalCustomerId]/revenue-opportunities';

export type InternalNotification = {
  id: string;
  createdAt: string;
  opportunityId: string | null;
  canonicalCustomerId: string | null;
  type: string | null;
  priority: Priority | null;
  reason: string | null;
};

export type NotificationsPage = { items: InternalNotification[]; total: number };

/**
 * Dashboard → Important pending actions (doc24; decision Nov 2, 2026): the newest internal notifications created by
 * automation, plus the total. `notifications` is null when the request failed — the rest of the dashboard still renders.
 */
export function ImportantPendingActions({
  workspaceId,
  notifications,
  showCustomerLinks,
}: {
  workspaceId: string;
  notifications: NotificationsPage | null;
  showCustomerLinks: boolean;
}) {
  return (
    <Block
        title="Important pending actions"
        description="Updates your automations flagged for attention."
        count={notifications && notifications.total > 0 ? `${notifications.total} total` : undefined}
        bodyClassName="px-5 py-2"
    >
      {notifications === null ? (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <ErrorText>Could not load notifications.</ErrorText>
          <RetryButton />
        </div>
      ) : notifications.items.length === 0 ? (
        <EmptyState
          title="Nothing flagged yet"
          message="Create an automation with the “Create internal notification” action to see notifications here."
          className="py-8"
        />
      ) : (
        <ul className="divide-y divide-border">
          {notifications.items.map((notification) => (
            <li key={notification.id} className="flex items-start justify-between gap-3 py-2.5">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-medium text-foreground">
                    {notification.type === 'checkout.abandoned' ? 'Checkout abandoned' : opportunityTypeLabel(notification.type ?? '')}
                  </span>
                  {notification.priority && <PriorityBadge priority={notification.priority} />}
                </div>
                <p className="text-[13px] text-foreground/80">{notification.reason}</p>
                <p className="text-xs text-muted-foreground" title={formatDateTime(notification.createdAt)}>
                  {formatRelative(notification.createdAt)}
                </p>
              </div>
              {showCustomerLinks && notification.canonicalCustomerId && (
                <Link
                  href={`/workspace/${workspaceId}/customers/${notification.canonicalCustomerId}`}
                  className="shrink-0 text-[13px] font-medium text-accent hover:underline"
                >
                  View customer
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}
