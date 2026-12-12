import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { verifyBearerSecret } from '../../common/auth/internal-cron.guard';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import type { Env } from '../../config/env.schema';

/** Operator-only billing actions (`BRAYN_BILLING_ADMIN_SECRET`). No signed-in user can pass: unset → 503, wrong → 401. */
@Injectable()
export class BillingAdminGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly logger: StructuredLoggerService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    verifyBearerSecret(
      context,
      this.config.get('BRAYN_BILLING_ADMIN_SECRET', { infer: true }),
      this.logger,
      'BillingAdminGuard',
      'Rejected billing admin request',
    );
    return true;
  }
}
