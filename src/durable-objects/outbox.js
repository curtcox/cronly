/** Claim and remove the first outbox entry under `prefix` in a single storage transaction. */
export function claimOutboxEntry(storage, prefix) {
  return storage.transaction(async tx => {
    const [entry] = await tx.list({ prefix, limit: 1 });
    if (!entry) return null;
    await tx.delete(entry[0]);
    return entry[1];
  });
}
