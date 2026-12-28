/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import { clearSubmittedDraft, NEW_TASK_DRAFT, sendActions, setDraft, submitNewTask, restoreDraft, steeredAt, steerKey, useDrafts } from '../src/store/draft.ts';

test('a steer labels only its own task, and only messages from then on', () => {
  const steers = { [steerKey('a/1', ' fix it ')]: 100 };
  assert.equal(steeredAt(steers, 'a/1', 'fix it', 100), 100);
  assert.equal(steeredAt(steers, 'a/1', 'fix it', 150), 100);
  assert.equal(steeredAt(steers, 'a/1', 'fix it', 99), undefined);
  assert.equal(steeredAt(steers, 'a/2', 'fix it', 150), undefined);
  assert.equal(steeredAt(steers, 'a/1', 'other', 150), undefined);
});

test('a failed send restores its text only into an empty field', () => {
  restoreDraft('k', 'first');
  assert.equal(useDrafts.getState().text.k, 'first');
  restoreDraft('k', 'second');
  assert.equal(useDrafts.getState().text.k, 'first');
});

test('the saved preference applies only to steerable runs, with a one-off long press', () => {
  assert.deepEqual(sendActions('steer', true), { tap: 'steer', hold: 'send' });
  assert.deepEqual(sendActions('queue', true), { tap: 'send', hold: 'steer' });
  for (const choice of ['steer', 'queue'] as const) {
    assert.deepEqual(sendActions(choice, false), { tap: 'send', hold: undefined });
  }
});

test('two taps on the new draft enter one submit, and a failure unlocks retry', async () => {
  let calls = 0;
  const fail = async () => { calls++; throw Error('offline'); };
  const first = submitNewTask(fail);
  assert.equal(useDrafts.getState().submitting, true);
  await Promise.all([assert.rejects(first, /offline/), submitNewTask(fail)]);
  assert.equal(useDrafts.getState().submitting, false);
  assert.equal(calls, 1);
  await submitNewTask(async () => { calls++; });
  assert.equal(calls, 2);
});

test('a delayed start only clears the prompt it submitted', async () => {
  setDraft(NEW_TASK_DRAFT, 'first');
  const pending = submitNewTask(async () => {
    await Promise.resolve();
    assert.equal(clearSubmittedDraft('first'), false);
  });
  setDraft(NEW_TASK_DRAFT, 'replacement');
  await pending;
  assert.equal(useDrafts.getState().text[NEW_TASK_DRAFT], 'replacement');
  assert.equal(clearSubmittedDraft('replacement'), true);
  assert.equal(useDrafts.getState().text[NEW_TASK_DRAFT], '');
});
