import { sql } from 'drizzle-orm';
import { check, index, pgTable, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { automationDefinitions } from './automation-definitions';
import { checkoutSessions } from './checkout-sessions';
import { id, timestamps, workspaceId } from './columns';
import { canonicalCustomers } from './canonical-customers';
import { revenueOpportunities } from './revenue-opportunities';

/**
 * Workspace notifications created only by Business Action Automation.
 * One per revenue opportunity or per automation and abandoned checkout.
 * Stores references only. Checkout notifications do not identify a shopper
 * and follow the checkout session's erasure and retention lifecycle.
 */
export const internalNotifications = pgTable(
  'internal_notifications',
  {
    id: id(),
    workspaceId: workspaceId(),
    opportunityId: uuid('opportunity_id').references(() => revenueOpportunities.id),
    canonicalCustomerId: uuid('canonical_customer_id').references(() => canonicalCustomers.id),
    automationId: uuid('automation_id').references(() => automationDefinitions.id),
    checkoutSessionId: uuid('checkout_session_id').references(() => checkoutSessions.id, { onDelete: 'cascade' }),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('internal_notifications_workspace_opportunity_unique').on(table.workspaceId, table.opportunityId),
    uniqueIndex('internal_notifications_checkout_automation_unique').on(table.checkoutSessionId, table.automationId),
    check('internal_notifications_source_check', sql`(
      ${table.opportunityId} is not null and ${table.canonicalCustomerId} is not null
      and ${table.checkoutSessionId} is null and ${table.automationId} is null
    ) or (
      ${table.checkoutSessionId} is not null and ${table.automationId} is not null
      and ${table.opportunityId} is null and ${table.canonicalCustomerId} is null
    )`),
    index('internal_notifications_workspace_created_idx').on(table.workspaceId, table.createdAt),
  ],
);
