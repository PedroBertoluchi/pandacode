import assert from 'node:assert/strict';
import test from 'node:test';
import { modelEffort, saveModelEffort } from '../src/model-effort.ts';

test('a legacy low value cannot make GPT-6.2 Sol start low, and model preferences stay separate', () => {
  const data = new Map([['pandacode.effort.codex', 'low']]);
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  assert.equal(modelEffort(storage, 'codex', 'gpt-6.2-sol'), 'high');
  saveModelEffort(storage, 'codex', 'gpt-6.2-sol', 'medium');
  assert.equal(modelEffort(storage, 'codex', 'gpt-6.2-sol'), 'medium');
  assert.equal(modelEffort(storage, 'codex', 'gpt-6.2-astra'), null);
  assert.equal(modelEffort(storage, 'codex', 'gpt-6.2-astra', true), 'low');
  saveModelEffort(storage, 'codex', 'gpt-6.2-astra', null);
  assert.equal(modelEffort(storage, 'codex', 'gpt-6.2-astra'), null);
  saveModelEffort(storage, 'codex', 'gpt-6.2-sol', null);
  assert.equal(modelEffort(storage, 'codex', 'gpt-6.2-sol'), 'high');
});
