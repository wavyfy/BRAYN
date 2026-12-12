import { createHmac, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProviderError, ServiceUnavailableError } from '../../common/errors/app-error';
import type { Env } from '../../config/env.schema';

export type RazorpaySubscription = {
  id: string;
  status: string;
  current_end?: number | null;
  /** How many billing cycles have been charged. */
  paid_count?: number;
  short_url?: string | null;
};

export type RazorpayInvoice = {
  id: string;
  subscription_id?: string | null;
  order_id?: string | null;
  status: string;
  amount: number;
  paid_at?: number | null;
  issued_at?: number | null;
  short_url?: string | null;
};

/**
 * The only code that talks to Razorpay. Test Mode only: it refuses to run unless BRAYN_BILLING_PAYMENTS is 'test' and
 * the key id is a test key, so a live key can never move money through this build.
 */
@Injectable()
export class RazorpayClient {
  constructor(private readonly config: ConfigService<Env, true>) {}

  private get keys(): { id: string; secret: string } | null {
    const id = this.config.get('RAZORPAY_KEY_ID', { infer: true });
    const secret = this.config.get('RAZORPAY_KEY_SECRET', { infer: true });
    const on = this.config.get('BRAYN_BILLING_PAYMENTS', { infer: true }) === 'test';
    return on && id?.startsWith('rzp_test_') && secret ? { id, secret } : null;
  }

  get enabled(): boolean {
    return this.keys !== null;
  }

  /** Separates cached plan ids between Razorpay test accounts. */
  get accountKey(): string {
    return this.keys?.id ?? '';
  }

  createPlan(input: { period: string; interval: number; name: string; amountPaise: number }): Promise<{ id: string }> {
    return this.request('POST', '/plans', {
      period: input.period,
      interval: input.interval,
      item: { name: input.name, amount: input.amountPaise, currency: 'INR' },
    });
  }

  createSubscription(input: { planId: string; totalCount: number; workspaceId: string }): Promise<RazorpaySubscription> {
    return this.request('POST', '/subscriptions', {
      plan_id: input.planId,
      total_count: input.totalCount,
      quantity: 1,
      customer_notify: true,
      notes: { workspace_id: input.workspaceId },
    });
  }

  getSubscription(id: string): Promise<RazorpaySubscription> {
    return this.request('GET', `/subscriptions/${encodeURIComponent(id)}`);
  }

  cancelSubscription(id: string, atCycleEnd: boolean): Promise<RazorpaySubscription> {
    return this.request('POST', `/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: atCycleEnd });
  }

  async listInvoices(subscriptionId: string): Promise<RazorpayInvoice[]> {
    const page = await this.request<{ items: RazorpayInvoice[] }>(
      'GET',
      `/invoices?subscription_id=${encodeURIComponent(subscriptionId)}`,
    );
    return page.items;
  }

  getInvoice(id: string): Promise<RazorpayInvoice> {
    return this.request('GET', `/invoices/${encodeURIComponent(id)}`);
  }

  /** Every attempt to pay an invoice's order, including authorised payments that were never captured. */
  async listOrderPayments(orderId: string): Promise<{ id: string; status: string; amount: number }[]> {
    const page = await this.request<{ items: { id: string; status: string; amount: number }[] }>(
      'GET',
      `/orders/${encodeURIComponent(orderId)}/payments`,
    );
    return page.items;
  }

  /** HMAC-SHA256 of the exact request bytes with the webhook secret. */
  verifyWebhook(rawBody: Buffer, signature: string | undefined): boolean {
    const secret = this.config.get('RAZORPAY_WEBHOOK_SECRET', { infer: true });
    if (!this.enabled || !secret) throw new ServiceUnavailableError('Billing webhooks are not configured.');
    if (!signature) return false;
    const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'));
    const given = Buffer.from(signature);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: object): Promise<T> {
    const keys = this.keys;
    if (!keys) throw new ServiceUnavailableError('Payments are not enabled.');
    let response: Response;
    try {
      response = await fetch(`https://api.razorpay.com/v1${path}`, {
        method,
        headers: {
          Authorization: `Basic ${Buffer.from(`${keys.id}:${keys.secret}`).toString('base64')}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ProviderError('The payment provider could not be reached.');
    }
    // The provider's body is never echoed: it can carry account and customer details.
    if (!response.ok) throw new ProviderError(`The payment provider refused the request (${response.status}).`);
    return (await response.json()) as T;
  }
}
