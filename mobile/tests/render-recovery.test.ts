import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverRender } from '../src/store/render-recovery.ts';

test('one automatic render retry per minute, including a repeated mount', () => {
  let attempts = 0;
  const retry = async () => { attempts++; };
  recoverRender(retry, 0);
  recoverRender(retry, 0);
  recoverRender(retry, 59_999);
  assert.equal(attempts, 1);
  recoverRender(retry, 60_000);
  assert.equal(attempts, 2);
});
