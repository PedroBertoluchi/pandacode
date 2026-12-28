let nextAttempt = 0;

export function recoverRender(retry: () => Promise<void>, now: number) {
  if (now < nextAttempt) return;
  nextAttempt = now + 60_000;
  void retry();
}
