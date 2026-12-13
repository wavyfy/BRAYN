import { z } from 'zod';
import { automationDefinitions } from '../../../database/schema/automation-definitions';

/** Mirrors RevenueOpportunityService's `OpportunityPriority`/`OpportunityType` — the only condition inputs available today. */
const opportunityPriorities = ['critical', 'high', 'medium', 'low'] as const;
/** Every type the Revenue Opportunity Detector produces (`OpportunityType`). */
export const opportunityTypes = ['reorder', 'win_back', 'vip_recognition', 'cross_sell', 'upsell', 'bundle'] as const;

export const automationConditionsSchema = z
  .object({
    priorityIn: z.array(z.enum(opportunityPriorities)).min(1).optional(),
    typeIn: z.array(z.enum(opportunityTypes)).min(1).optional(),
  })
  .optional();

const automationTriggerTypes = automationDefinitions.triggerType.enumValues;
export const automationActionTypes = automationDefinitions.actionType.enumValues;

type TriggerType = (typeof automationTriggerTypes)[number];
type ActionType = (typeof automationActionTypes)[number];

export function invalidAutomationPair(triggerType: TriggerType, actionType: ActionType): string | undefined {
  if (triggerType === 'checkout.abandoned' && actionType !== 'internal_notification.create') {
    return 'Abandoned checkouts can only create internal notifications.';
  }
  if (triggerType === 'customer_health.recalculated' && actionType === 'internal_notification.create') {
    return 'Internal notifications require a new revenue opportunity or an abandoned checkout.';
  }
}

/**
 * `triggerType` and `actionType` default to the original pair for callers
 * that don't set them, preserving existing behavior exactly.
 */
export const createAutomationSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    triggerType: z.enum(automationTriggerTypes).default('revenue_opportunity.created'),
    actionType: z.enum(automationActionTypes).default('generate_recommendations'),
    conditions: automationConditionsSchema,
  })
  .superRefine(({ triggerType, actionType }, ctx) => {
    const message = invalidAutomationPair(triggerType, actionType);
    if (message) ctx.addIssue({ code: 'custom', message, path: ['actionType'] });
  });

/**
 * `z.input`, not `z.infer`/`z.output` — `triggerType` must stay optional
 * on this type since `.default(...)` only resolves it during an actual
 * `.parse()` (the ZodValidationPipe boundary); a caller that constructs
 * this object directly (every existing service-level test, and any
 * future direct `AutomationService.create()` caller) still needs to be
 * able to omit it, exactly as before this field existed.
 */
export type CreateAutomationInput = z.input<typeof createAutomationSchema>;
