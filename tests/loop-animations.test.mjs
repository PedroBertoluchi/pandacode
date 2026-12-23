import test from 'node:test';
import assert from 'node:assert/strict';

const { isLoop, loopBeat, loopFlows, loopFrameMs, loopKind, nextBeatIn } = await import('../src/loop-animations-policy.ts');

test('opacity pulses and the lead line flow beat at 8 fps, spinners at 24, and a calm window slows them to 2 and 8', () => {
  assert.equal(loopFrameMs('pulse', false), 125);
  assert.equal(Math.round(1000 / loopFrameMs('motion', false)), 24);
  assert.equal(loopFrameMs('pulse', true), 500);
  assert.equal(loopFrameMs('motion', true), 125);
});

test('every slower beat lands on a faster one, so two kinds never ask for frames of their own', () => {
  for (const [slow, fast] of [[125, 125 / 3], [500, 125]]) {
    for (let beat = 0; beat < 50; beat++) assert.ok(Math.abs((beat * slow) / fast - Math.round((beat * slow) / fast)) < 1e-6);
  }
});

test('the next beat is always ahead, and lands on the shared grid', () => {
  assert.equal(nextBeatIn(0, 125), 125);
  assert.equal(nextBeatIn(130, 125), 120);
  assert.equal(loopBeat(250, 125), 2);
  assert.equal(loopBeat(3 * (125 / 3), 125 / 3), 3);
  for (let now = 0; now < 2000; now += 7.3) assert.ok(nextBeatIn(now, 125 / 3) >= 1);
});

test('only keyframes that touch nothing but opacity or a line dash count as a pulse', () => {
  assert.equal(loopKind([{ offset: 0, opacity: '1', easing: 'ease-in-out', composite: 'auto', computedOffset: 0 }, { offset: 0.5, opacity: '0.45' }]), 'pulse');
  assert.equal(loopKind([{ offset: 1, strokeDashoffset: '-14px' }]), 'pulse');
  assert.equal(loopKind([{ offset: 1, transform: 'rotate(360deg)' }]), 'motion');
  assert.equal(loopKind([{ offset: 1, backgroundPosition: '200% 0' }]), 'motion');
});

test('only a line dash flow counts as a flow, not an opacity pulse', () => {
  assert.equal(loopFlows([{ offset: 0, strokeDashoffset: '0px', easing: 'linear' }, { offset: 1, strokeDashoffset: '-14px' }]), true);
  assert.equal(loopFlows([{ offset: 0.5, opacity: '0.45' }]), false);
});

test('only infinite animations count as loops', () => {
  assert.equal(isLoop({ iterations: Infinity, duration: 1600 }), true);
  assert.equal(isLoop({ iterations: 1, duration: 1600 }), false);
  assert.equal(isLoop({}), false);
});
