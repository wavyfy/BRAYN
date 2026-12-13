import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../config/env.schema';
import { parseCatalog, priceFor } from './catalog';
import { RazorpayClient } from './razorpay.client';

const client = (env: Record<string, string>) =>
  new RazorpayClient({ get: (key: string) => env[key] } as unknown as ConfigService<Env, true>);
const test = { BRAYN_BILLING_PAYMENTS: 'test', RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 's' };

describe('RazorpayClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['a live key', { ...test, RAZORPAY_KEY_ID: 'rzp_live_x' }],
    ['payments off', { ...test, BRAYN_BILLING_PAYMENTS: 'off' }],
    ['no secret', { ...test, RAZORPAY_KEY_SECRET: '' }],
  ])('never calls Razorpay with %s', async (_, env) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(client(env).enabled).toBe(false);
    await expect(client(env).getSubscription('sub_1')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not repeat the provider’s error body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('card 4111 declined', { status: 400 })));
    await expect(client(test).getSubscription('sub_1')).rejects.not.toThrow(/4111/);
  });
});

describe('plan catalog', () => {
  const catalog = parseCatalog('{"starter":{"monthlyPaise":1000}}');

  it('discounts quarterly by 10% and yearly by 20%', () => {
    expect(priceFor(catalog, 'starter', 'monthly')).toBe(1000);
    expect(priceFor(catalog, 'starter', 'quarterly')).toBe(2700);
    expect(priceFor(catalog, 'starter', 'yearly')).toBe(9600);
  });

  it.each([undefined, 'not json', '{"starter":{"monthlyPaise":-1}}', '{"gold":{}}'])(
    'invents no price from %s',
    (raw) => expect(priceFor(parseCatalog(raw), 'starter', 'monthly')).toBeNull(),
  );
});
