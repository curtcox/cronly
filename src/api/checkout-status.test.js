import { it, expect } from 'vitest';
import Stripe from 'stripe';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { namespace } from '../../test-utils/storage.js';
import { grossUp } from '../utils/cost-policy.js';

function setup() {
  const env = { ENVIRONMENT: 'local', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake' };
  env.ACCOUNTS = namespace(AccountDO, env);
  const request = (path, account = 'alice') => worker.fetch(new Request(`https://cronly.org${path}`, { headers: account ? { Authorization: `LocalDev ${account}` } : {} }), env);
  return { env, request };
}

it('confirms credit only from the signed webhook receipt in the caller’s account', async () => {
  const { env, request } = setup();
  const path = '/api/payments/checkout/cs_test_paid';
  expect(await (await request(path)).json()).toMatchObject({ credited: false, credit_microdollars: 0, credited_at: null, balance_microdollars: 0, cost_microdollars: 0 });
  const stripe = new Stripe(env.STRIPE_SECRET_KEY);
  const event = { type: 'checkout.session.completed', data: { object: { id: 'cs_test_paid', mode: 'payment', payment_status: 'paid', currency: 'usd', amount_total: grossUp(500), client_reference_id: 'alice', metadata: { account: 'alice', product: 'cronly', credit_cents: '500' } } } };
  const fulfill = async () => {
    const payload = JSON.stringify(event);
    return worker.fetch(new Request('https://cronly.org/webhooks/stripe', { method: 'POST', headers: { 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret: env.STRIPE_WEBHOOK_SECRET }) }, body: payload }), env);
  };
  expect((await fulfill()).status).toBe(200);
  const confirmed = await (await request(path)).json();
  expect(confirmed).toMatchObject({ credited: true, credit_microdollars: 5000000, credited_at: expect.any(Number), balance_microdollars: 5000000, cost_microdollars: 0 });
  // The session identifier conveys no authority and reveals no other account's receipt.
  expect(await (await request(path, 'bob')).json()).toMatchObject({ credited: false, credit_microdollars: 0, credited_at: null, balance_microdollars: 0 });
  event.type = 'checkout.session.async_payment_succeeded';
  expect((await fulfill()).status).toBe(200);
  expect(await (await request(path)).json()).toEqual(confirmed);
  expect((await (await request('/api/transactions')).json()).items).toHaveLength(1);
});

it('requires a signed-in session and validates the session identifier', async () => {
  const { request } = setup();
  expect((await request('/api/payments/checkout/cs_test_paid', null)).status).toBe(401);
  for (const id of ['unknown', 'cs_', 'cs_bad%2Fpath', `cs_${'a'.repeat(201)}`]) {
    const response = await request(`/api/payments/checkout/${id}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid_checkout', cost_microdollars: 0 });
  }
});
