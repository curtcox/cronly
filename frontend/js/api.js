let localUser = sessionStorage.getItem('cronly-local-user');
let dbaSession = sessionStorage.getItem('cronly-dba-session');
let clerk;
let device;
/** @type {(gate: any) => void} */
let onGate = () => {};
/** @type {(request: { method: string, url: string, status?: number, code?: string, requestId?: string | null }) => void} */
let onRequest = () => {};
/** Fetch the public deployment settings; never exposes Worker secrets. */
export async function settings() {
  return (await fetch('/api/public/config')).json();
}
/** Bind Clerk, a devicebasedauth.org device session (an SDK client), a DBA OIDC token, or a local user. */
export function setAuth(value) {
  if (typeof value === 'string') {
    if (value.startsWith('crs_')) {
      dbaSession = value;
      sessionStorage.setItem('cronly-dba-session', value);
    } else {
      localUser = value;
      sessionStorage.setItem('cronly-local-user', value);
    }
  } else if (typeof value?.fetchWithGates === 'function') {
    device = value;
  } else {
    clerk = value;
  }
}
/** The device session in use, if the workspace signed in with devicebasedauth.org. */
export function getDevice() {
  return device || null;
}
/** Read the current DBA OIDC sign-in token (`crs_...`), if present. */
export function getDbaSession() {
  return dbaSession;
}
/** Called once per request whose devicebasedauth.org gates are still deciding. */
export function onGatePending(callback) {
  onGate = callback;
}
/** Called with how each API request ended: `{ method, url, status, code, requestId }`, never what it carried. */
export function onRequestEnd(callback) {
  onRequest = callback;
}
/** Read the current local development identity. */
export function getLocalUser() {
  return localUser;
}
/** Clear local/DBA/Clerk auth; DBA OIDC sessions are revoked server-side; device sessions delete their key. */
export async function signOut() {
  const token = dbaSession;
  sessionStorage.removeItem('cronly-local-user');
  localUser = null;
  sessionStorage.removeItem('cronly-dba-session');
  dbaSession = null;
  if (token) {
    await fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
  }
  if (device) {
    const { forgetDevice } = await import('./device.js');
    await forgetDevice(device);
    device = null;
  }
  if (clerk) await clerk.signOut();
  location.reload();
}
async function authHeader() {
  if (device) return null;
  if (dbaSession) return `Bearer ${dbaSession}`;
  if (clerk) {
    const token = await clerk.session?.getToken();
    if (token) return `Bearer ${token}`;
  }
  return localUser ? `LocalDev ${localUser}` : null;
}

/**
 * JSON transport with fresh Clerk/DBA session tokens (or a device's signed proofs) and bounded
 * idempotency keys. Device requests answer DPoP nonce challenges and wait while gates decide.
 */
export async function api(path, method = 'GET', body, idempotency) {
  const headers = { 'Content-Type': 'application/json' };
  const authorization = await authHeader();
  if (authorization) headers.Authorization = authorization;
  if (method !== 'GET') headers['Idempotency-Key'] = idempotency || crypto.randomUUID();
  const init = { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
  let response;
  let data;
  try {
    response = device
      ? await device.fetchWithGates(path, init, { onPending: gate => onGate(gate) })
      : await fetch(path, init);
    data = await response.json();
  } finally {
    onRequest({ method, url: path, status: response?.status, code: data?.code, requestId: response?.headers.get('cf-ray') });
  }
  if (!response.ok) {
    const expired = device && response.status === 401 && data.code !== 'use_dpop_nonce';
    const suffix = expired ? '. This device can no longer sign in here; sign out and enroll it again.' : '';
    throw Object.assign(new Error(`${data.error} (${data.code})${suffix}`), { status: response.status, code: data.code });
  }
  return data;
}
/** Escape every dynamic string inserted into HTML. */
export function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, char => entities[char]);
}
/** Keep integer accounting internal while displaying readable USD. */
export function dollars(value) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 6
  }).format((value || 0) / 1000000);
}
