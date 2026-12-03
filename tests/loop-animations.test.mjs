import test from 'node:test';
import assert from 'node:assert/strict';

const { loopEasing, onlyOpacity, isLoop } = await import('../src/loop-animations-policy.ts');

test('opacity pulses step at 8 fps, motion at 24, never fewer than 4 steps, never repeating the cycle seam', () => {
  assert.equal(loopEasing(1600, true), 'steps(13, jump-end)');
  assert.equal(loopEasing(120, true), 'steps(4, jump-end)');
  assert.equal(loopEasing(900, false), 'steps(22, jump-end)');
  assert.equal(loopEasing(2000, false), 'steps(48, jump-end)');
});

test('only keyframes that touch nothing but opacity count as a pulse', () => {
  assert.equal(onlyOpacity([{ offset: 0, opacity: '1', easing: 'ease-in-out', composite: 'auto', computedOffset: 0 }, { offset: 0.5, opacity: '0.45' }]), true);
  assert.equal(onlyOpacity([{ offset: 1, transform: 'rotate(360deg)' }]), false);
  assert.equal(onlyOpacity([{ offset: 1, backgroundPosition: '200% 0' }]), false);
});

test('only infinite animations count as loops', () => {
  assert.equal(isLoop({ iterations: Infinity, duration: 1600 }), true);
  assert.equal(isLoop({ iterations: 1, duration: 1600 }), false);
  assert.equal(isLoop({}), false);
});
