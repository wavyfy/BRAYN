import { Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Public } from '../../common/auth/public.decorator';
import { SkipRateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { BillingService } from './billing.service';

/** No Clerk session: the signature over the raw body is the authentication (same pattern as WebhookController). */
@Controller('billing/webhooks/razorpay')
export class BillingWebhookController {
  constructor(private readonly billing: BillingService) {}

  @Public()
  @SkipRateLimit()
  @Post()
  @HttpCode(200)
  receive(@Req() request: FastifyRequest) {
    const signature = request.headers['x-razorpay-signature'];
    return this.billing.handleWebhook(
      request.rawBody ?? Buffer.alloc(0),
      typeof signature === 'string' ? signature : undefined,
    );
  }
}
