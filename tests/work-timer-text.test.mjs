import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import ts from 'typescript';
import { setText } from '../src/set-text.ts';

function functionSource(name) {
  const source = ts.createSourceFile('main.ts', readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  let found;
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(source);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return stripTypeScriptTypes(found);
}

test('running clocks change their text nodes, so no :has() rule sees a child list change', () => {
  let replaced = 0;
  const cardText = { nodeType: 3, data: '1s' };
  const card = {
    firstChild: cardText,
    get textContent() { return cardText.data; },
    set textContent(value) { replaced++; cardText.data = value; },
  };
  const text = { nodeType: 3, data: '1s' };
  const timer = {
    dataset: { startedAt: '0' }, title: '', firstChild: text, closest: () => null,
    get textContent() { return text.data; },
    set textContent(value) { replaced++; text.data = value; },
  };
  const document = { querySelector: selector => selector.includes('.turn-card-time') ? card : null, querySelectorAll: () => [timer] };
  new Function('state', 'document', 'formatDuration', 'workStart', 'Date', 'setText', `${functionSource('refreshWorkTimers')} refreshWorkTimers();`)(
    { sessionId: 'open', streams: new Map([['open', { startedAt: 0 }]]) }, document, ms => `${ms / 1000}s`, () => 0, { now: () => 2000 }, setText,
  );
  assert.equal(text.data, '2s');
  assert.equal(cardText.data, '2s');
  assert.equal(timer.title, 'Working for 2s');
  assert.equal(replaced, 0);
});
