export const NO_STORE = { 'Cache-Control': 'no-store' };

export function domainProofError(code, message, status) {
  return Response.json({ code, error: message }, { status, headers: NO_STORE });
}
