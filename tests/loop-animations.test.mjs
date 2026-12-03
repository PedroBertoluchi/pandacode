import test from 'node:test';
import assert from 'node:assert/strict';

const { loopSteps, isLoop, LOOP_FPS } = await import('../src/loop-animations-policy.ts');

test('looping animations update about LOOP_FPS times a second, never fewer than 4 steps a cycle', () => {
  assert.equal(LOOP_FPS, 8);
  assert.equal(loopSteps(1600), 13);
  assert.equal(loopSteps(2000), 16);
  assert.equal(loopSteps(900), 7);
  assert.equal(loopSteps(120), 4);
});

test('only infinite animations count as loops', () => {
  assert.equal(isLoop({ iterations: Infinity, duration: 1600 }), true);
  assert.equal(isLoop({ iterations: 1, duration: 1600 }), false);
  assert.equal(isLoop({}), false);
});
