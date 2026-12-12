import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema';
import { BillingService } from './billing.service';
import { parseCatalog, type FeatureKey, type LimitKey } from './catalog';

export type { FeatureKey, LimitKey };
export type Entitlement = { allowed: true } | { allowed: false; reason: 'no_subscription' | 'limit_reached' };

/**
 * The only place that answers "may this workspace do that?". Nothing calls it yet; see ENFORCEMENT.md.
 *
 * Enforcement is OFF unless `BRAYN_BILLING_ENFORCEMENT` is exactly 'true', and OFF allows everything without reading
 * any billing state. ON refuses a workspace with no paying or complimentary subscription.
 */
@Injectable()
export class EntitlementService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly billing: BillingService,
  ) {}

  private get enforced() {
    return this.config.get('BRAYN_BILLING_ENFORCEMENT', { infer: true }) === 'true';
  }

  /** `currentCount` is how many the workspace holds now; a limit the catalog does not set is not limited. */
  async checkLimit(workspaceId: string, limit: LimitKey, currentCount: number): Promise<Entitlement> {
    if (!this.enforced) return { allowed: true };
    const tier = await this.billing.entitledTier(workspaceId);
    if (!tier) return { allowed: false, reason: 'no_subscription' };
    const max = parseCatalog(this.config.get('BRAYN_BILLING_CATALOG', { infer: true }))[tier]?.limits[limit];
    if (max !== undefined && currentCount >= max) return { allowed: false, reason: 'limit_reached' };
    return { allowed: true };
  }

  /** Every plan has every feature until the founder decides otherwise, so the feature key is not read yet. */
  async checkFeature(...[workspaceId]: [workspaceId: string, feature: FeatureKey]): Promise<Entitlement> {
    if (!this.enforced) return { allowed: true };
    const tier = await this.billing.entitledTier(workspaceId);
    return tier ? { allowed: true } : { allowed: false, reason: 'no_subscription' };
  }
}
