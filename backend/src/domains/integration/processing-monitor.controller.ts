import { Controller, Get, HttpStatus, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Public } from '../../common/auth/public.decorator';
import { InternalMonitorGuard } from '../../common/auth/internal-monitor.guard';
import { ProcessingMonitorService } from './processing-monitor.service';

/**
 * Webhook and background-job alerting for an external uptime monitor (same read-only `BRAYN_MONITOR_SECRET` as the
 * other monitors): 200 while nothing needs attention, 503 while something does; a failing query is a 500, never
 * healthy. Two routes so the two severities raise separate incidents. Bodies are counts only, across all workspaces.
 *
 * - `processing` (critical): a delivery of a connected store was given up (`dead_letter`) and waits for a replay.
 * - `processing/warnings`: deliveries delayed, or an import/reconciliation that ended incomplete or stopped moving.
 */
@Public()
@UseGuards(InternalMonitorGuard)
@Controller('internal/monitor/processing')
export class ProcessingMonitorController {
  constructor(private readonly monitor: ProcessingMonitorService) {}

  @Get()
  async critical(@Res({ passthrough: true }) reply: FastifyReply) {
    const { deadLetterWebhooks, deadLetterWebhooksDisconnected } = await this.monitor.counts();
    return this.respond(reply, deadLetterWebhooks === 0, { deadLetterWebhooks, deadLetterWebhooksDisconnected });
  }

  @Get('warnings')
  async warnings(@Res({ passthrough: true }) reply: FastifyReply) {
    const { delayedWebhooks, incompleteImports, incompleteReconciliations, stalledImports, stalledReconciliations } =
      await this.monitor.counts();
    const found = { delayedWebhooks, incompleteImports, incompleteReconciliations, stalledImports, stalledReconciliations };
    return this.respond(reply, Object.values(found).every((count) => count === 0), found);
  }

  private respond<T extends Record<string, number>>(reply: FastifyReply, healthy: boolean, counts: T) {
    reply.header('Cache-Control', 'no-store');
    reply.status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return { healthy, ...counts };
  }
}
