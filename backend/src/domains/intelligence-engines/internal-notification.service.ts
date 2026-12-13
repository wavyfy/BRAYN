import { Injectable } from '@nestjs/common';
import { and, count, desc, eq, isNotNull, or } from 'drizzle-orm';
import { automationDefinitions } from '../../database/schema/automation-definitions';
import { checkoutSessions } from '../../database/schema/checkout-sessions';
import { internalNotifications } from '../../database/schema/internal-notifications';
import { revenueOpportunities } from '../../database/schema/revenue-opportunities';
import { DatabaseService } from '../../database/database.service';
import { NotFoundError, ValidationError } from '../../common/errors/app-error';
import { TERMINAL_STATUSES } from './revenue-opportunity.service';

/** Dashboard "Important pending actions" shows the newest 10 (doc24); the API never returns more than this per request. */
export const DEFAULT_NOTIFICATIONS_LIMIT = 10;
export const MAX_NOTIFICATIONS_LIMIT = 50;

/**
 * Internal notifications (doc10 "Merchant / System Notification"; decisions
 * Nov 2, 2026 — see internal-notifications schema). Created only through
 * the `internal_notification.create` action, which Business Action
 * Automation executes via AI Action Control. Checkout notifications use
 * fixed copy; opportunity content is read from the opportunity on list.
 */
@Injectable()
export class InternalNotificationService {
  constructor(private readonly database: DatabaseService) {}

  /**
   * One notification per opportunity: a second automation firing for the
   * same opportunity gets the existing notification's id back, not a new row.
   * The opportunity must belong to this workspace and customer, and still be
   * open: a replay or manual retry after it closed must not put a closed
   * opportunity back in front of the merchant (doc10 — closed opportunities
   * don't reappear), so that is a permanent (non-retryable) failure.
   */
  async createForOpportunity(workspaceId: string, canonicalCustomerId: string, opportunityId: string): Promise<{ id: string; created: boolean }> {
    const [opportunity] = await this.database.client
      .select({ id: revenueOpportunities.id, status: revenueOpportunities.status })
      .from(revenueOpportunities)
      .where(
        and(
          eq(revenueOpportunities.workspaceId, workspaceId),
          eq(revenueOpportunities.canonicalCustomerId, canonicalCustomerId),
          eq(revenueOpportunities.id, opportunityId),
        ),
      )
      .limit(1);
    if (!opportunity) {
      throw new NotFoundError('No opportunity with that id exists for this customer.');
    }
    if ((TERMINAL_STATUSES as readonly string[]).includes(opportunity.status)) {
      throw new ValidationError(`This opportunity is no longer open (${opportunity.status}).`);
    }

    const [inserted] = await this.database.client
      .insert(internalNotifications)
      .values({ workspaceId, opportunityId, canonicalCustomerId })
      .onConflictDoNothing()
      .returning({ id: internalNotifications.id });
    if (inserted) return { id: inserted.id, created: true };

    const [existing] = await this.database.client
      .select({ id: internalNotifications.id })
      .from(internalNotifications)
      .where(and(eq(internalNotifications.workspaceId, workspaceId), eq(internalNotifications.opportunityId, opportunityId)))
      .limit(1);
    return { id: existing.id, created: false };
  }

  async createForCheckout(workspaceId: string, checkoutSessionId: string, automationId: string): Promise<{ id: string; created: boolean }> {
    const [source] = await this.database.client
      .select({ id: checkoutSessions.id })
      .from(checkoutSessions)
      .innerJoin(automationDefinitions, and(
        eq(automationDefinitions.workspaceId, checkoutSessions.workspaceId),
        eq(automationDefinitions.id, automationId),
        eq(automationDefinitions.triggerType, 'checkout.abandoned'),
        eq(automationDefinitions.actionType, 'internal_notification.create'),
      ))
      .where(and(eq(checkoutSessions.workspaceId, workspaceId), eq(checkoutSessions.id, checkoutSessionId)))
      .limit(1);
    if (!source) throw new NotFoundError('No abandoned checkout and notification automation match this workspace.');

    const [inserted] = await this.database.client
      .insert(internalNotifications)
      .values({ workspaceId, checkoutSessionId, automationId })
      .onConflictDoNothing({ target: [internalNotifications.checkoutSessionId, internalNotifications.automationId] })
      .returning({ id: internalNotifications.id });
    if (inserted) return { id: inserted.id, created: true };

    const [existing] = await this.database.client.select({ id: internalNotifications.id })
      .from(internalNotifications)
      .where(and(
        eq(internalNotifications.workspaceId, workspaceId),
        eq(internalNotifications.checkoutSessionId, checkoutSessionId),
        eq(internalNotifications.automationId, automationId),
      ))
      .limit(1);
    if (!existing) throw new NotFoundError('The checkout notification no longer exists.');
    return { id: existing.id, created: false };
  }

  /**
   * Newest first, with the workspace total.
   * Merged customers are not followed here (doc08 UCIR boundary — this domain doesn't read identity tables);
   * the customer page reports a merged id with its `mergedIntoId`.
   */
  async list(workspaceId: string, limit = DEFAULT_NOTIFICATIONS_LIMIT) {
    const [items, [totals]] = await Promise.all([
      this.database.client
        .select({
          id: internalNotifications.id,
          createdAt: internalNotifications.createdAt,
          opportunityId: internalNotifications.opportunityId,
          canonicalCustomerId: internalNotifications.canonicalCustomerId,
          checkoutSessionId: internalNotifications.checkoutSessionId,
          type: revenueOpportunities.type,
          priority: revenueOpportunities.priority,
          reason: revenueOpportunities.reason,
        })
        .from(internalNotifications)
        .leftJoin(
          revenueOpportunities,
          and(eq(revenueOpportunities.id, internalNotifications.opportunityId), eq(revenueOpportunities.workspaceId, internalNotifications.workspaceId)),
        )
        .where(and(eq(internalNotifications.workspaceId, workspaceId), or(isNotNull(internalNotifications.checkoutSessionId), isNotNull(revenueOpportunities.id))))
        .orderBy(desc(internalNotifications.createdAt), desc(internalNotifications.id))
        .limit(Math.min(Math.max(limit, 1), MAX_NOTIFICATIONS_LIMIT)),
      this.database.client.select({ total: count() }).from(internalNotifications).where(eq(internalNotifications.workspaceId, workspaceId)),
    ]);
    return {
      items: items.map(({ checkoutSessionId, ...item }) => checkoutSessionId ? {
        ...item,
        type: 'checkout.abandoned',
        reason: 'A checkout ended without an order.',
      } : item),
      total: Number(totals?.total ?? 0),
    };
  }
}
