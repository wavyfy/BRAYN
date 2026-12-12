import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema';

export type LimitKey = 'members' | 'integrations' | 'customers' | 'ai_requests';
/** Candidates only: which of these a plan gates is a founder decision. */
export type FeatureKey = 'ask_brayn' | 'customer_summary' | 'automations' | 'knowledge_uploads';

export type Entitlement = { allowed: true } | { allowed: false; reason: 'no_subscription' };

/**
 * The only place that answers "may this workspace do that?". Nothing calls it yet; see ENFORCEMENT.md.
 *
 * Enforcement is OFF unless `BRAYN_BILLING_ENFORCEMENT` is exactly 'true', and OFF allows everything without reading
 * any billing state. There are no plans or subscriptions yet, so ON refuses: an early switch-on fails closed.
 */
@Injectable()
export class EntitlementService {
  constructor(private readonly config: ConfigService<Env, true>) {}

  async checkLimit(workspaceId: string, limit: LimitKey): Promise<Entitlement> {
    return this.decide(workspaceId, limit);
  }

  async checkFeature(workspaceId: string, feature: FeatureKey): Promise<Entitlement> {
    return this.decide(workspaceId, feature);
  }

  // The arguments are the contract callers code against; the decision reads them once plans exist.
  private decide(...[]: [workspaceId: string, key: LimitKey | FeatureKey]): Entitlement {
    if (this.config.get('BRAYN_BILLING_ENFORCEMENT', { infer: true }) !== 'true') return { allowed: true };
    return { allowed: false, reason: 'no_subscription' };
  }
}
