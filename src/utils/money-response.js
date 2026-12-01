/** Standard cross-site money headers mirror the public JSON, including receipt replays. */
export function moneyHeaders(data = {}) {
  return { ...(Number.isSafeInteger(data.cost_microdollars) ? { 'X-Cost-Microdollars': String(data.cost_microdollars) } : {}),
    ...(Number.isSafeInteger(data.balance_microdollars) ? { 'X-Balance-Microdollars': String(data.balance_microdollars) } : {}) };
}

/** Keep native quote fields while adding the shared operation/price contract. */
export function quoteAliases(data, operation, balance) {
  if (!Number.isSafeInteger(data.quote_microdollars)) return {};
  return { operation, price_microdollars: data.quote_microdollars,
    ...(Number.isSafeInteger(balance?.balance_microdollars) ? { sufficient: balance.balance_microdollars - (balance.held_microdollars || 0) >= data.quote_microdollars } : {}) };
}

/** Deposit help uses deployment configuration, never request host headers or URL credentials. */
export function depositUrl(env) {
  const fallback = 'https://cronly.org/app.html#account';
  try {
    const url = new URL(env.APP_ORIGIN || 'https://cronly.org');
    const local = env.ENVIRONMENT === 'local' && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !local) || url.username || url.password) return fallback;
    return new URL('/app.html#account', url).href;
  } catch { return fallback; }
}
