const EFFORT_KEY = 'pandacode.effort.';
const EFFORT_ID = /^[A-Za-z0-9._-]{1,40}$/;
const key = (provider: string, model: string) => EFFORT_KEY + provider + '/' + model;

export function modelEffort(storage: Pick<Storage, 'getItem'>, provider: string, model: string, useLegacy = false): string | null {
  const fallback = provider === 'codex' && model === 'gpt-6.2-sol' ? 'high' : null;
  try {
    const saved = storage.getItem(key(provider, model));
    const effort = saved ?? fallback ?? (useLegacy ? storage.getItem(EFFORT_KEY + provider) : null);
    return effort && EFFORT_ID.test(effort) ? effort : fallback;
  } catch { return fallback; }
}

export function saveModelEffort(storage: Pick<Storage, 'setItem'>, provider: string, model: string, effort: string | null): void {
  try { storage.setItem(key(provider, model), effort && EFFORT_ID.test(effort) ? effort : ''); } catch { /* A per-device preference only. */ }
}
