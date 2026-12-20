/** Wake the account by the requested time without delaying earlier work. */
export async function alarmBy(tx, at) {
  const alarm = await tx.getAlarm();
  if (alarm === null || alarm > at) await tx.setAlarm(at);
}
