/**
 * Revoke access for the usual charge, or for nothing when the charge cannot be collected: an empty
 * balance, a spent budget or a ledger outage must not keep a leaked credential alive
 * (PRINCIPLES.md §10.2). Each credential was paid for when it was created, so the free
 * revocations are bounded by paid creations.
 * @template T
 * @param {(waived: boolean) => Promise<T>} revoke
 * @returns {Promise<T>}
 */
export async function revokeEvenUnfunded(revoke) {
  try {
    return await revoke(false);
  } catch (error) {
    if (error.status !== 402 && error.code !== 'ledger_unavailable') throw error;
    return revoke(true);
  }
}
