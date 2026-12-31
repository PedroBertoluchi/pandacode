/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearMatchingDraft,
  decodeDrafts,
  draftKey,
  encodeDrafts,
  hydrateDrafts,
  NEW_TASK_DRAFT,
  roomDraftKey,
  setDraft,
  useDrafts,
} from '../src/store/draft.ts';

test('encodeDrafts and decodeDrafts round-trip non-empty drafts and drop blanks or malformed values', () => {
  const encoded = encodeDrafts({
    [NEW_TASK_DRAFT]: 'Ship the fix',
    [draftKey('mac', 's1')]: 'Follow up',
    [roomDraftKey('mac', 'r1')]: 'Hello room',
    empty: '   \n  ',
  });
  const decoded = decodeDrafts(encoded);
  assert.deepEqual(decoded, {
    [NEW_TASK_DRAFT]: 'Ship the fix',
    [draftKey('mac', 's1')]: 'Follow up',
    [roomDraftKey('mac', 'r1')]: 'Hello room',
  });
  assert.deepEqual(decodeDrafts('not json'), {});
  assert.deepEqual(decodeDrafts('[]'), {});
  assert.deepEqual(decodeDrafts(JSON.stringify({ ok: 'kept', bad: 123, blank: '  ' })), { ok: 'kept' });
});

test('encodeDrafts respects the size budget without throwing', () => {
  const encoded = encodeDrafts({ a: '123456', b: 'abcdef' }, 10);
  assert.deepEqual(decodeDrafts(encoded), { a: '123456' });
});

test('hydrateDrafts restores saved drafts without overwriting text already typed in memory', () => {
  useDrafts.setState({ text: { [roomDraftKey('mac', 'r1')]: 'Typed now' } });
  hydrateDrafts({
    [NEW_TASK_DRAFT]: 'Restored new task',
    [roomDraftKey('mac', 'r1')]: 'Older stored text',
  });
  assert.equal(useDrafts.getState().text[NEW_TASK_DRAFT], 'Restored new task');
  assert.equal(useDrafts.getState().text[roomDraftKey('mac', 'r1')], 'Typed now');
});

test('clearMatchingDraft clears only when the draft still equals what was sent', () => {
  const key = roomDraftKey('mac', 'r2');
  setDraft(key, 'First message');
  assert.equal(clearMatchingDraft(key, 'Old message'), false);
  assert.equal(useDrafts.getState().text[key], 'First message');
  assert.equal(clearMatchingDraft(key, 'First message'), true);
  assert.equal(useDrafts.getState().text[key], '');
});
