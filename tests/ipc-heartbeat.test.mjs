import test from 'node:test';
import assert from 'node:assert/strict';

const { shouldReload, MISSES_BEFORE_RELOAD, RELOAD_GAP } = await import('../src/ipc-heartbeat-policy.ts');

test('the window reloads only after consecutive missed beats and never twice within the gap', () => {
  const now = 100 * RELOAD_GAP;
  assert.equal(shouldReload(MISSES_BEFORE_RELOAD - 1, 0, now), false);
  assert.equal(shouldReload(MISSES_BEFORE_RELOAD, 0, now), true);
  assert.equal(shouldReload(MISSES_BEFORE_RELOAD, now - RELOAD_GAP + 1, now), false);
  assert.equal(shouldReload(MISSES_BEFORE_RELOAD, now - RELOAD_GAP, now), true);
});
