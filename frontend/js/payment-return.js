/** Stripe can redirect before its signed webhook reaches the ledger. */
import { api, getDevice, dollars as usd } from './api.js';

/** Show only ledger-confirmed credit, with bounded polling and an explicit retry. */
export function paymentReturn(target, onConfirmed) {
  const url = new URL(location.href); const id = url.searchParams.get('checkout_session');
  const cancelled = url.searchParams.get('checkout_cancelled') === '1';
  if (!id && !cancelled) return;
  target.hidden = false;
  const forgetReturn = () => {
    url.searchParams.delete('checkout_session'); url.searchParams.delete('checkout_cancelled');
    history.replaceState(null, '', `${url.pathname}${url.search}${location.hash}`);
  };
  if (!id) {
    target.textContent = 'Checkout cancelled. No new credit has been confirmed. You can review another deposit below.';
    forgetReturn(); return;
  }
  if (!/^cs_[a-zA-Z0-9_]{1,200}$/.test(id)) {
    target.textContent = 'Invalid payment return. Check your transactions or contact support@cronly.org.';
    forgetReturn(); return;
  }
  const status = document.createElement('p'); const retry = document.createElement('button');
  retry.type = 'button'; retry.className = 'secondary'; retry.textContent = 'Check payment status';
  target.replaceChildren(status, retry);
  let checking = false;
  async function check() {
    if (checking || !target.isConnected) return;
    checking = true; retry.hidden = true;
    status.textContent = 'Waiting for payment confirmation. Credit appears after the signed payment notification arrives.';
    try {
      // Device reads are billed; repeated checks require an explicit click.
      const attempts = getDevice() ? 1 : 10;
      for (let attempt = 0; attempt < attempts && target.isConnected; attempt++) {
        const receipt = await api(`/api/payments/checkout/${encodeURIComponent(id)}`);
        if (!target.isConnected) return;
        if (receipt.credited) {
          status.textContent = `${usd(receipt.credit_microdollars)} credit confirmed. Your balance is ready for jobs.`;
          forgetReturn();
          try { await onConfirmed(); }
          catch { if (target.isConnected) status.textContent += ' Refresh the page to update your balance and transactions.'; }
          return;
        }
        if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 2000));
      }
      status.textContent = 'Payment is not confirmed yet. If you completed payment, do not pay again; check back here or contact support@cronly.org.';
      retry.hidden = false;
    } catch {
      if (target.isConnected) {
        status.textContent = 'Unable to check payment confirmation. Please retry or contact support@cronly.org before paying again.';
        retry.hidden = false;
      }
    } finally { checking = false; }
  }
  retry.addEventListener('click', check);
  check();
}
