import assert from 'node:assert/strict';
import test from 'node:test';
import { sendExisting } from '../src/connect/resume-send.ts';
import { LOST } from '../src/connect/rpc.ts';

const refusal = 'Restore or reopen the task and stop its agent before starting it.';
const current = { sessionId: 'existing', running: false, stage: 'completed' };

test('a refused Recent message reopens only its idle completed task and keeps one send id', async () => {
  const calls: string[] = [];
  const result = await sendExisting('existing', 'one', async id => {
    calls.push(id);
    if (calls.length === 1) throw new Error(refusal);
    return { queued: false };
  }, async (method, params) => {
    calls.push(method);
    assert.equal(params.sessionId, 'existing');
    if (method === 'thread.goal') return current;
    assert.deepEqual(params, { sessionId: 'existing', stage: 'review' });
    return { ...current, stage: 'review' };
  });
  assert.deepEqual(result, { queued: false });
  assert.deepEqual(calls, ['one', 'thread.goal', 'thread.setStage', 'one']);
});

test('normal sends, timeouts and permission errors never change the stage', async () => {
  const unexpected = async () => assert.fail('unexpected stage request');
  assert.equal(await sendExisting('s', 'one', async () => true, unexpected), true);
  for (const text of [LOST, 'Access denied']) {
    await assert.rejects(sendExisting('s', 'one', async () => { throw new Error(text); }, unexpected), { message: text });
  }
});

test('busy, missing or changed tasks never reopen or send twice', async () => {
  for (const task of [{ ...current, running: true }, { ...current, stage: 'review' }, { ...current, sessionId: 'another' }]) {
    let sends = 0;
    await assert.rejects(sendExisting('existing', 'one', async () => { sends++; throw new Error(refusal); }, async method => {
      assert.equal(method, 'thread.goal');
      return task;
    }), { message: refusal });
    assert.equal(sends, 1);
  }
});

test('a refused or unconfirmed reopen never retries the prompt', async () => {
  for (const problem of [LOST, 'Archived']) {
    let sends = 0;
    await assert.rejects(sendExisting('existing', 'one', async () => { sends++; throw new Error(refusal); }, async method => {
      if (method === 'thread.goal') return current;
      throw new Error(problem);
    }), /reopen/i);
    assert.equal(sends, 1);
  }
});
