import test from 'node:test';
import assert from 'node:assert/strict';

const { CACHE_TTL_MS, COLD_HANDOFF_TOKENS, NEW_CHAT_TOKENS, cacheExpiredAlert, cacheState, cacheTtl, contextPercent, formatCountdown, needsTimer, pillText, recommend } = await import('../src/context-status.ts');
const NOW = 1_000_000_000;
const usage = percent => ({ usedTokens: percent * 2000, contextWindow: 200000 });
const tokens = (usedTokens, contextWindow = 1_000_000) => ({ usedTokens, contextWindow });
const guess = cacheTtl('claude');
const warm = cacheState({ lastResponseAt: NOW - 1000, running: false, now: NOW, ttl: guess });
const cold = cacheState({ lastResponseAt: NOW - CACHE_TTL_MS - 1, running: false, now: NOW, ttl: guess });

test('only Claude has a known cache, and a reported tier is not a guess', () => {
  assert.deepEqual(cacheTtl('claude'), { ttlMs: CACHE_TTL_MS, estimated: true });
  assert.deepEqual(cacheTtl('claude', 3_600_000), { ttlMs: 3_600_000, estimated: false });
  assert.deepEqual(cacheTtl('claude', 300_000), { ttlMs: 300_000, estimated: false });
  for (const provider of ['codex', 'glm', 'mimo', 'opencode', '', null, undefined]) assert.equal(cacheTtl(provider, 300_000), null, String(provider));
});

test('the cache is warm for its lifetime after the last activity, then cold', () => {
  const at = ago => cacheState({ lastResponseAt: NOW - ago, running: false, now: NOW, ttl: guess });
  assert.deepEqual(at(108_000), { state: 'warm', remainingMs: CACHE_TTL_MS - 108_000, live: false, estimated: true });
  assert.equal(at(CACHE_TTL_MS).state, 'cold');
  assert.equal(at(CACHE_TTL_MS - 1).state, 'warm');
  assert.equal(cacheState({ lastResponseAt: null, running: false, now: NOW, ttl: guess }).state, 'cold');
  assert.equal(cacheState({ lastResponseAt: NOW + 5000, running: false, now: NOW, ttl: guess }).remainingMs, CACHE_TTL_MS, 'clock skew never shows more than the lifetime');
  assert.equal(cacheState({ lastResponseAt: NOW - 600_000, running: false, now: NOW, ttl: cacheTtl('claude', 3_600_000) }).state, 'warm', 'the 1 hour tier outlasts 5 minutes');
});

test('a running turn keeps the cache warm', () => {
  assert.deepEqual(cacheState({ lastResponseAt: 0, running: true, now: NOW, ttl: guess }), { state: 'warm', remainingMs: CACHE_TTL_MS, live: true, estimated: true });
});

test('the clock only ticks for a warm cache that is not being refreshed, and not while hidden', () => {
  assert.equal(needsTimer(warm, false), true);
  assert.equal(needsTimer(warm, true), false);
  assert.equal(needsTimer(cold, false), false);
  assert.equal(needsTimer(cacheState({ running: true, now: NOW, ttl: guess }), false), false);
  assert.equal(needsTimer(null, false), false);
});

test('percent and countdown formatting, with ~ on a guessed lifetime and no cache text without one', () => {
  assert.equal(contextPercent(usage(62)), 62);
  assert.equal(contextPercent({ usedTokens: 500, contextWindow: 100 }), 100);
  assert.equal(contextPercent({ usedTokens: 500, contextWindow: null }), null);
  assert.equal(formatCountdown(192_000), '3:12');
  assert.equal(formatCountdown(59_001), '1:00');
  assert.equal(formatCountdown(-5), '0:00');
  assert.deepEqual(pillText(usage(62), cacheState({ lastResponseAt: NOW - 108_000, running: false, now: NOW, ttl: guess })), { percent: '62%', cache: '~cache warm 58:12' });
  assert.deepEqual(pillText(usage(62), cacheState({ lastResponseAt: NOW - 108_000, running: false, now: NOW, ttl: cacheTtl('claude', 300_000) })), { percent: '62%', cache: 'cache warm 3:12' });
  assert.deepEqual(pillText(usage(40), cold), { percent: '40%', cache: '~cache cold' });
  assert.deepEqual(pillText(null, cold), { percent: '?%', cache: '~cache cold' });
  assert.deepEqual(pillText(usage(62), null), { percent: '62%', cache: '' });
  assert.equal(pillText(usage(10), cacheState({ running: true, now: NOW, ttl: guess })).cache, '~cache warm');
});

test('the lifetime guessed for Claude is the 1 hour tier, and a reported 5 minute tier still wins', () => {
  assert.equal(CACHE_TTL_MS, 3_600_000);
  assert.deepEqual(cacheTtl('claude'), { ttlMs: 3_600_000, estimated: true });
  const at = (ago, ttl) => cacheState({ lastResponseAt: NOW - ago, running: false, now: NOW, ttl });
  assert.equal(at(10 * 60_000, guess).state, 'warm', 'ten minutes idle is still warm');
  assert.equal(at(47 * 60_000 + 12_000, guess).remainingMs, 12 * 60_000 + 48_000);
  assert.equal(at(61 * 60_000, guess).state, 'cold');
  assert.equal(at(10 * 60_000, cacheTtl('claude', 300_000)).state, 'cold', 'a reported 5 minute tier expires at 5 minutes');
});

test('the countdown reads like 47:12 for a long lifetime', () => {
  const state = cacheState({ lastResponseAt: NOW - (12 * 60_000 + 48_000), running: false, now: NOW, ttl: guess });
  assert.equal(pillText(tokens(50_000), state).cache, '~cache warm 47:12');
});

test('with a cold cache a new chat is recommended from 100k tokens, whatever the window size', () => {
  assert.equal(COLD_HANDOFF_TOKENS, 100_000);
  assert.equal(recommend(tokens(99_999), cold).action, 'continue');
  assert.equal(recommend(tokens(100_000), cold).action, 'handoff');
  assert.equal(recommend(tokens(210_000), cold).action, 'handoff', '21% of a 1M window still counts');
  assert.equal(recommend(tokens(150_000, null), cold).action, 'handoff', 'no window reported: tokens decide');
  assert.equal(recommend(tokens(210_000), warm).action, 'continue', 'a warm cache at 21% keeps going');
  assert.equal(recommend(usage(60), null).action, 'continue', 'no known cache: only the window counts');
  assert.match(recommend(tokens(210_000), cold).reason, /next message would send 210k tokens again.*starts near 65k/);
  assert.match(recommend(tokens(210_000), cold).reason, /probably expired/);
  assert.match(recommend(tokens(210_000), cacheState({ lastResponseAt: 0, running: false, now: NOW, ttl: cacheTtl('claude', 3_600_000) })).reason, /cache expired:/);
  assert.match(recommend(tokens(40_000), cold).reason, /only 40k tokens are in use/);
  assert.doesNotMatch(recommend(tokens(210_000), cold).reason, /summary/, 'the new chat gets the recent messages, not a summary');
});

test('the 70% window rule is unchanged and applies with a warm cache', () => {
  assert.equal(recommend(usage(69), warm).action, 'continue');
  assert.equal(recommend(usage(70), warm).action, 'handoff');
  assert.match(recommend(usage(85), warm).reason, /85% full/);
  assert.equal(recommend(usage(75), null).action, 'handoff');
  assert.equal(recommend(null, cold).action, 'continue');
  assert.equal(recommend({ usedTokens: 5, contextWindow: null }, cold).action, 'continue');
});

test('the pill says what the next message costs once an expired cache is worth leaving', () => {
  assert.equal(NEW_CHAT_TOKENS, 65_000);
  assert.equal(cacheExpiredAlert(tokens(210_000), cold), true);
  assert.equal(cacheExpiredAlert(tokens(40_000), cold), false);
  assert.equal(cacheExpiredAlert(tokens(210_000), warm), false);
  assert.equal(cacheExpiredAlert(tokens(210_000), null), false);
  assert.equal(pillText(tokens(210_000), cold).cache, '~cache expired · resends 210k · new chat ~65k');
  const reported = cacheState({ lastResponseAt: 0, running: false, now: NOW, ttl: cacheTtl('claude', 3_600_000) });
  assert.equal(pillText(tokens(210_000), reported).cache, 'cache expired · resends 210k · new chat ~65k');
  assert.equal(pillText(tokens(40_000), cold).cache, '~cache cold');
});
