/** Card deposits have a separate payment total, rather than a charge to prepaid credit. */
import { api, dollars as usd } from './api.js';
import { state, clearNotice } from './workspace.js';
import { review, reviewed } from './review.js';

/** Quote the full card payment before opening Stripe; local credit stays payment-free. */
export async function deposit(form, amount) {
  const button = form.querySelector('button');
  if (button.disabled) return;
  button.disabled = true; clearNotice();
  try {
    if (state.deployment.local) {
      await reviewed('/api/dev/deposit', 'POST', { amount_microdollars: amount * 1000000 }, undefined, () => form.isConnected);
      return;
    }
    const path = '/api/payments/checkout'; const body = { credit_cents: Math.round(amount * 100) };
    const quote = await api(`${path}?dry_run=1`, 'POST', body);
    if (!form.isConnected) return;
    const idempotency = crypto.randomUUID();
    const detail = `Prepaid credit: ${usd(quote.credit_cents * 10000)}\nCard payment cost (non-refundable): ${usd(quote.card_cost_cents * 10000)}\nTotal charged to your card: ${usd(quote.total_cents * 10000)}\n\nYour cronly balance receives the full ${usd(quote.credit_cents * 10000)} credit after payment is confirmed.`;
    review('Review card payment', quote.total_cents * 10000, detail, async () => {
      const result = await api(path, 'POST', body, idempotency);
      location.href = result.url;
    }, 'Continue to Stripe');
  } catch (error) { if (form.isConnected) throw error; }
  finally { button.disabled = false; }
}
