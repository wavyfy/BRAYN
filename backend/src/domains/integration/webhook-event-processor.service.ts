import { IntegrationService } from './integration.service';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { and, asc, eq, inArray, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { DatabaseService } from '../../database/database.service';
import { integrations } from '../../database/schema/integrations';
import { integrationWebhookEvents } from '../../database/schema/integration-webhook-events';
import { withRetry } from '../../common/async/retry';
import { createEvent, type DomainEvent } from '../../common/events/domain-event';
import { EventBus } from '../../common/events/event-bus.service';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { scrubSensitive } from '../../common/logging/scrub-sensitive';
import { CustomerService } from '../commerce/customer.service';
import { ProductService } from '../commerce/product.service';
import { OrderService } from '../commerce/order.service';
import { CollectionService } from '../commerce/collection.service';
import { IdentityResolutionService } from '../identity-resolution/identity-resolution.service';
import { isWebhookResourceEvent, type WebhookResourceEvent } from './provider-adapter.interface';
import type { IntegrationProvider } from './dto/connect-integration.schema';
import { upsertGuestCustomers } from './guest-customers';
import { CheckoutSessionService } from './checkout-session.service';
import { LockBusyError } from '../../database/lock-wait';

/** Claims (processing attempts) before a delivery is dead-lettered. */
export const WEBHOOK_MAX_ATTEMPTS = 5;
/** How long one claim is held; far above one record's processing time. Past it, the claim counts as abandoned. */
export const WEBHOOK_LEASE_MS = 2 * 60_000;
/** Backoff before attempt n+1 is `RETRY_BASE_DELAY_MS * 2^(n-1)`: 30s, 1m, 2m, 4m. */
const RETRY_BASE_DELAY_MS = 30_000;
/** A delivery blocked by an erasure lock waits this long before it is due again. */
export const WEBHOOK_LOCK_BUSY_DELAY_MS = 60_000;
/** Lock contention keeps the retry budget only while the delivery is younger than this (from `received_at`). */
export const WEBHOOK_LOCK_BUSY_WINDOW_MS = 24 * 60 * 60_000;
/** In-process retries within one attempt, for sub-second transient blips (the existing `withRetry` convention). */
const IN_ATTEMPT_RETRIES = 3;
/** Longest the recovery sweep sleeps with nothing scheduled: the bound on noticing another instance's abandoned work. */
export const WEBHOOK_MAX_IDLE_MS = 60 * 60_000;
const MIN_SWEEP_DELAY_MS = 1_000;
const SWEEP_ERROR_MAX_DELAY_MS = 10 * 60_000;
/** Bounds one poll tick, so a large backlog can't monopolize a tick. */
const MAX_EVENTS_PER_TICK = 50;

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The stored payload is the normalized record round-tripped through jsonb,
 * so its Date fields (`sourceUpdatedAt`, `sourceCreatedAt`, `processedAt`,
 * … — every normalized timestamp field ends in `At`) come back as ISO
 * strings. Restores them so the commerce upserts get the Dates they expect.
 *
 * ponytail: keyed on the `…At` naming convention of the Normalized* types;
 * replace with a per-resource schema parse if a non-timestamp `…At` field
 * ever appears.
 */
function reviveDates(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    return key.endsWith('At') && ISO_TIMESTAMP.test(value) ? new Date(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => reviveDates(item));
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, reviveDates(v, k)]));
  }
  return value;
}

/** `checkout.abandoned` (doc21): a checkout session ended without an order, with the last stage the provider reported. */
export interface CheckoutAbandonedPayload {
  integrationId: string;
  checkoutSessionId: string;
  /** Internal row id, independent of the provider's session identifier. */
  checkoutId: string;
  stage: string;
  occurredAt: string;
  currency: string | null;
  itemCount: number;
  /** Set only when linked to an existing canonical customer (exact email). */
  canonicalCustomerId: string | null;
}

/** Wake-up signal only — the row it names is the actual work item. */
export interface WebhookReceivedPayload {
  webhookEventId: string;
}

export interface ClaimedWebhookEvent {
  id: string;
  workspaceId: string;
  integrationId: string;
  provider: IntegrationProvider;
  payload: unknown;
  claimToken: string;
  /** This claim's attempt number (1-based). */
  attempt: number;
}

/**
 * Applies webhook-delivered records to commerce data (doc 06 — Integration
 * produces normalized data, the owning domain stores it), driven by the
 * durable `integration_webhook_events` rows (see that schema's lifecycle
 * comment), never by in-memory delivery alone:
 *
 * - `integration.webhook.received` (emitted by WebhookIngestService after
 *   the row is committed) is only a wake-up: it claims that one row now.
 * - `startPolling()` (called once from main.ts — never in tests) sweeps
 *   every due `pending` row and every `processing` row whose lease
 *   expired, so a lost wake-up, a crashed worker, or a restart only
 *   delays processing, never loses it.
 *
 * Claiming is one UPDATE over a `FOR UPDATE SKIP LOCKED` subselect that
 * stamps a fresh `claimToken`: concurrent workers (other instances, or a
 * wake-up racing a poll) never claim the same row at once, and every
 * outcome write is conditioned on that token (see `finish()`).
 *
 * Doc 21 "Processing Failure" / doc 07 "Job Lifecycle": a failed attempt
 * goes back to `pending` with exponential backoff; after
 * WEBHOOK_MAX_ATTEMPTS it moves to `dead_letter` (replayable via
 * WebhookIngestService.replay) — never retried forever, never dropped.
 *
 * A busy erasure lock is not the delivery's fault: it goes back to `pending`, delayed, without using an attempt, for
 * up to 24 hours after it arrived; after that it is dead-lettered.
 *
 * Business-event semantics are not decided here: an order delivery is
 * applied with `emitDomainEvents`, and OrderService (the commerce domain)
 * emits `order.created`/`order.updated`/`order.cancelled`/
 * `refund.processed` for the state change it actually applied. A retried
 * attempt re-applies already-stored state, so it emits nothing new.
 */
@Injectable()
export class WebhookEventProcessorService implements OnModuleDestroy {
  private pollTimer?: NodeJS.Timeout;
  private nextSweepAt = Infinity;
  private polling?: { maxIdleMs: number; workspaceId?: string };
  private sweepErrors = 0;
  private ticking = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly customerService: CustomerService,
    private readonly productService: ProductService,
    private readonly orderService: OrderService,
    private readonly collectionService: CollectionService,
    private readonly identityResolutionService: IdentityResolutionService,
    private readonly logger: StructuredLoggerService,
    private readonly eventBus: EventBus,
    private readonly checkoutSessionService: CheckoutSessionService,
    private readonly integrationService?: IntegrationService,
  ) {}

  @OnEvent('integration.webhook.received')
  async handleWebhookReceived(event: DomainEvent<WebhookReceivedPayload>): Promise<void> {
    try {
      await this.processEvent(event.payload.webhookEventId);
    } catch (error) {
      // The row is still pending (or its claim will expire) — the poller picks it up.
      this.wakeWithin(RETRY_BASE_DELAY_MS);
      this.logger.event('error', 'Webhook wake-up processing threw; left for the recovery poller', 'WebhookEventProcessorService', {
        webhookEventId: event.payload.webhookEventId,
        integrationId: event.entityId,
        workspaceId: event.workspaceId,
        error: scrubSensitive(error instanceof Error ? error.message : String(error)),
      });
    }
  }

  /** Claims and processes one specific row, if it's currently claimable. Returns whether this call processed it. */
  async processEvent(webhookEventId: string): Promise<boolean> {
    const [claimed] = await this.claim({ webhookEventId });
    if (!claimed) return false;
    await this.run(claimed);
    return true;
  }

  /** Claims and processes due/abandoned rows one at a time until none remain (bounded per call). Returns how many were processed. */
  async processDue(maxEvents = MAX_EVENTS_PER_TICK, scope: { workspaceId?: string } = {}): Promise<number> {
    let processed = 0;
    while (processed < maxEvents) {
      const [claimed] = await this.claim(scope);
      if (!claimed) break;
      await this.run(claimed);
      processed++;
    }
    return processed;
  }

  /**
   * Recovery sweep without a fixed interval, so an idle database can suspend: it sweeps at start (restart
   * recovery), then sleeps until the earliest pending retry or lease expiry, capped at `maxIdleMs`.
   */
  startPolling(options: { maxIdleMs?: number; workspaceId?: string } = {}): void {
    if (this.polling) return;
    this.polling = { maxIdleMs: options.maxIdleMs ?? WEBHOOK_MAX_IDLE_MS, workspaceId: options.workspaceId };
    void this.tick();
  }

  onModuleDestroy(): void {
    this.polling = undefined;
    clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    this.nextSweepAt = Infinity;
  }

  /** Brings the next sweep forward to at most `delayMs` from now; never pushes it back. No-op unless polling. */
  private wakeWithin(delayMs: number): void {
    if (!this.polling) return;
    const delay = Math.min(Math.max(delayMs, MIN_SWEEP_DELAY_MS), this.polling.maxIdleMs);
    const at = Date.now() + delay;
    if (at >= this.nextSweepAt) return;
    clearTimeout(this.pollTimer);
    this.nextSweepAt = at;
    this.pollTimer = setTimeout(() => void this.tick(), delay);
    this.pollTimer.unref();
  }

  /** Milliseconds (DB clock) until the earliest pending retry or claim expiry; null when there is neither. */
  async msUntilNextDue(scope: { workspaceId?: string } = {}): Promise<number | null> {
    const t = integrationWebhookEvents;
    const [row] = await this.database.client
      .select({
        ms: sql<string | null>`extract(epoch from (min(case when ${t.status} = 'pending' then ${t.nextAttemptAt} else ${t.lockedUntil} end) - now())) * 1000`,
      })
      .from(t)
      .where(and(inArray(t.status, ['pending', 'processing']), scope.workspaceId ? eq(t.workspaceId, scope.workspaceId) : undefined));
    return row?.ms == null ? null : Number(row.ms);
  }

  /**
   * Atomically claims up to `limit` claimable rows: `pending` and due, or
   * `processing` with an expired lease. Each claim gets a fresh token, a
   * new lease, and an incremented attempt count.
   */
  /** `workspaceId` narrows the sweep to one workspace — the recovery poller never passes it; tests sharing the dev DB do, so they can't claim each other's rows. */
  async claim(options: { webhookEventId?: string; workspaceId?: string; limit?: number } = {}): Promise<ClaimedWebhookEvent[]> {
    const t = integrationWebhookEvents;
    const claimable = this.database.client
      .select({ id: t.id })
      .from(t)
      .where(
        and(
          options.webhookEventId ? eq(t.id, options.webhookEventId) : undefined,
          options.workspaceId ? eq(t.workspaceId, options.workspaceId) : undefined,
          or(
            and(eq(t.status, 'pending'), lte(t.nextAttemptAt, sql`now()`)),
            and(eq(t.status, 'processing'), lt(t.lockedUntil, sql`now()`)),
          ),
        ),
      )
      .orderBy(asc(t.nextAttemptAt))
      .limit(options.limit ?? 1)
      .for('update', { skipLocked: true });

    const rows = await this.database.client
      .update(t)
      .set({
        status: 'processing',
        claimToken: sql`gen_random_uuid()`,
        lockedUntil: sql`now() + ${WEBHOOK_LEASE_MS} * interval '1 millisecond'`,
        retryCount: sql`${t.retryCount} + 1`,
      })
      // `= any(array(...))` runs the locking subquery exactly once. With `in (...)` a plan may re-run it and claim
      // more rows than the limit; only the first is processed and the rest sit until their lease expires.
      .where(sql`${t.id} = any(array(${claimable}))`)
      .returning({
        id: t.id,
        workspaceId: t.workspaceId,
        integrationId: t.integrationId,
        payload: t.payload,
        claimToken: t.claimToken,
        attempt: t.retryCount,
        provider: sql<IntegrationProvider>`(select ${integrations.provider} from ${integrations} where ${integrations.id} = ${t.integrationId})`,
      });

    return rows as ClaimedWebhookEvent[];
  }

  /** Marks a claimed row processed. Returns false (and writes nothing) if the claim is no longer this worker's. */
  async complete(claimed: Pick<ClaimedWebhookEvent, 'id' | 'claimToken'>): Promise<boolean> {
    return this.finish(claimed, { status: 'processed', processedAt: new Date(), error: null });
  }

  private async run(claimed: ClaimedWebhookEvent): Promise<void> {
    if (claimed.attempt > WEBHOOK_MAX_ATTEMPTS) {
      // Only reachable via repeated lease expiry: every attempt crashed or hung before reporting.
      await this.fail(claimed, 'Processing was abandoned (worker crash or timeout) on every attempt.');
      return;
    }
    if (claimed.payload === null) {
      // Cleared by a customer erasure: the personal data is gone and there is nothing left to apply.
      await this.complete(claimed);
      return;
    }
    // A released quarantined delivery is sealed (see WebhookIngestService); it opens only with the production key.
    const opened = this.integrationService?.openSealedJson(claimed.payload);
    const payload = reviveDates(opened === undefined ? claimed.payload : opened);
    if (!isWebhookResourceEvent(payload)) {
      await this.fail(claimed, 'Stored payload is not a recognized webhook resource event.', { permanent: true });
      return;
    }

    try {
      await withRetry(() => this.applyResource(claimed.workspaceId, claimed.integrationId, claimed.provider, payload), {
        maxAttempts: IN_ATTEMPT_RETRIES,
        // A busy lock already cost a full bounded wait: reschedule instead of holding up the rest of the batch.
        shouldRetry: (error) => !(error instanceof LockBusyError),
      });
    } catch (error) {
      if (error instanceof LockBusyError) {
        await this.deferForBusyLock(claimed, error.lock);
        return;
      }
      await this.fail(claimed, error instanceof Error ? error.message : 'Unknown error');
      return;
    }

    // A checkout signal's personal data now lives (minimized, retention-governed) in checkout_sessions; the raw
    // delivery copy is cleared so no second, ungoverned copy remains. The row stays for X-Event-Id dedup.
    const completed =
      payload.resource === 'checkout'
        ? await this.finish(claimed, { status: 'processed', processedAt: new Date(), error: null, payload: null })
        : await this.complete(claimed);
    if (!completed) {
      this.logger.event('warn', 'Webhook processed by a worker whose claim had already been taken over; outcome not recorded', 'WebhookEventProcessorService', this.logContext(claimed));
    }
  }

  /**
   * One claim-fenced statement puts the delivery back and returns the attempt this claim took, so a crash either
   * leaves that done or leaves the lease to expire (which then uses the attempt). The 24-hour check is in the same
   * statement, against the database clock and `received_at`, which nothing updates.
   */
  private async deferForBusyLock(claimed: ClaimedWebhookEvent, lock: string): Promise<void> {
    const t = integrationWebhookEvents;
    const deferred = await this.finish(
      claimed,
      {
        status: 'pending',
        retryCount: sql`${t.retryCount} - 1`,
        error: 'Waiting for an erasure lock; rescheduled without using a retry.',
        nextAttemptAt: sql`now() + ${WEBHOOK_LOCK_BUSY_DELAY_MS} * interval '1 millisecond'`,
      },
      sql`${t.receivedAt} > now() - ${WEBHOOK_LOCK_BUSY_WINDOW_MS} * interval '1 millisecond'`,
    );
    if (deferred) {
      this.logger.event('warn', 'Webhook deferred: erasure lock busy', 'WebhookEventProcessorService', { ...this.logContext(claimed), lock });
      return;
    }
    // Past the window (or the claim was lost, in which case this fenced write changes nothing either).
    const recorded = await this.finish(claimed, {
      status: 'dead_letter',
      error: 'An erasure lock was still busy 24 hours after this delivery arrived. It can be replayed.',
    });
    this.logger.event('error', 'Webhook lock-busy window ended', 'WebhookEventProcessorService', { ...this.logContext(claimed), lock, outcomeRecorded: recorded });
  }

  /** Reschedules with backoff, or dead-letters once attempts are exhausted (or immediately for a permanent failure). */
  private async fail(claimed: ClaimedWebhookEvent, rawMessage: string, options: { permanent?: boolean } = {}): Promise<void> {
    // Persisted alongside the row (doc 21 "Processing Failure") — scrubbed like any other log destination.
    const error = scrubSensitive(rawMessage);
    const exhausted = options.permanent || claimed.attempt >= WEBHOOK_MAX_ATTEMPTS;
    const retryDelayMs = RETRY_BASE_DELAY_MS * 2 ** (claimed.attempt - 1);
    const recorded = exhausted
      ? await this.finish(claimed, { status: 'dead_letter', error })
      : await this.finish(claimed, {
          status: 'pending',
          error,
          nextAttemptAt: sql`now() + ${retryDelayMs} * interval '1 millisecond'`,
        });
    if (!exhausted) this.wakeWithin(retryDelayMs);

    this.logger.event(
      'error',
      exhausted ? 'Webhook processing failed permanently — moved to dead_letter' : 'Webhook processing attempt failed — rescheduled with backoff',
      'WebhookEventProcessorService',
      { ...this.logContext(claimed), maxAttempts: WEBHOOK_MAX_ATTEMPTS, error, outcomeRecorded: recorded },
    );
  }

  /** The fencing point: every outcome write requires the row to still hold this worker's claim token. */
  private async finish(
    claimed: Pick<ClaimedWebhookEvent, 'id' | 'claimToken'>,
    set: PgUpdateSetSource<typeof integrationWebhookEvents>,
    onlyIf?: SQL,
  ): Promise<boolean> {
    const t = integrationWebhookEvents;
    const rows = await this.database.client
      .update(t)
      .set({ ...set, claimToken: null, lockedUntil: null })
      .where(and(eq(t.id, claimed.id), eq(t.status, 'processing'), eq(t.claimToken, claimed.claimToken), onlyIf))
      .returning({ id: t.id });
    return rows.length > 0;
  }

  private async tick(): Promise<void> {
    this.nextSweepAt = Infinity;
    // The running sweep reschedules from the database when it ends, so nothing is lost by skipping.
    if (this.ticking || !this.polling) return;
    this.ticking = true;
    const { maxIdleMs, workspaceId } = this.polling;
    let delay = maxIdleMs;
    try {
      await this.processDue(MAX_EVENTS_PER_TICK, { workspaceId });
      // +1ms rounding: waking a fraction early would find the row not yet due.
      delay = Math.ceil((await this.msUntilNextDue({ workspaceId })) ?? maxIdleMs) + 1;
      this.sweepErrors = 0;
    } catch (error) {
      delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** this.sweepErrors++, SWEEP_ERROR_MAX_DELAY_MS);
      this.logger.event('error', 'Webhook recovery poll failed', 'WebhookEventProcessorService', {
        error: scrubSensitive(error instanceof Error ? error.message : String(error)),
      });
    } finally {
      this.ticking = false;
    }
    this.wakeWithin(delay);
  }

  private logContext(claimed: ClaimedWebhookEvent) {
    return {
      webhookEventId: claimed.id,
      integrationId: claimed.integrationId,
      workspaceId: claimed.workspaceId,
      attempt: claimed.attempt,
    };
  }

  private async applyResource(
    workspaceId: string,
    integrationId: string,
    provider: IntegrationProvider,
    payload: WebhookResourceEvent,
  ): Promise<void> {
    switch (payload.resource) {
      case 'customer':
        await this.customerService.upsertMany(workspaceId, integrationId, provider, [payload.data]);
        await this.identityResolutionService.resolveMany(workspaceId, provider, [payload.data.externalId]);
        break;
      case 'product':
        await this.productService.upsertMany(workspaceId, integrationId, provider, [payload.data]);
        break;
      case 'order':
        await upsertGuestCustomers(this.customerService, this.identityResolutionService, workspaceId, integrationId, provider, [payload.data]);
        await this.orderService.upsertMany(workspaceId, integrationId, provider, [payload.data], { emitDomainEvents: true });
        break;
      case 'fulfillment':
        await this.orderService.upsertFulfillments(workspaceId, integrationId, provider, [payload.data]);
        break;
      case 'refund':
        await this.orderService.upsertRefunds(workspaceId, integrationId, provider, [payload.data], { emitDomainEvents: true });
        break;
      case 'collection':
        await this.collectionService.upsertMany(workspaceId, integrationId, provider, [payload.data]);
        break;
      case 'checkout': {
        if (provider !== 'flexype') {
          throw new Error(`Checkout signals are not supported for provider "${provider}".`);
        }
        const recorded = await this.checkoutSessionService.record(workspaceId, integrationId, provider, payload.data);
        // Emitted and awaited even when the session is already recorded: a delivery is only marked processed once its
        // listeners succeeded, so a transient failure retries. Listeners are idempotent per checkout.
        // doc21 normalized integration event — no personal data; a customer id only when linked to an existing customer.
        await this.eventBus.emitAsync(
          createEvent<CheckoutAbandonedPayload>({
            type: 'checkout.abandoned',
            workspaceId,
            entityId: payload.data.sessionId,
            idempotencyKey: `${integrationId}:${payload.data.sessionId}`,
            payload: {
              integrationId,
              checkoutSessionId: payload.data.sessionId,
              checkoutId: recorded.checkoutId,
              stage: payload.data.stage,
              occurredAt: new Date(payload.data.occurredAt).toISOString(),
              currency: payload.data.currency,
              itemCount: payload.data.items.reduce((sum, item) => sum + item.quantity, 0),
              canonicalCustomerId: recorded.canonicalCustomerId,
            },
          }),
        );
        break;
      }
    }
  }
}
