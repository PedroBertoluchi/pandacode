export const BEAT_EVERY = 15_000;
export const BEAT_TIMEOUT = 20_000;
export const MISSES_BEFORE_RELOAD = 2;
export const RELOAD_GAP = 5 * 60_000;

export function shouldReload(misses: number, lastReload: number, now = Date.now()): boolean {
  return misses >= MISSES_BEFORE_RELOAD && now - lastReload >= RELOAD_GAP;
}
