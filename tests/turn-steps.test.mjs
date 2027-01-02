import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shortText, stepsHtml, turnSteps } from '../src/turn-steps.ts';

const row = (id, role, content, minute) => ({ id, role, content, createdAt: Date.UTC(2027, 0, 1, 12, minute) });
const tool = (id, minute, command, status = 'completed') => row(id, 'tool', JSON.stringify({ type: 'tool_activity', version: 1, id: 't' + id, name: 'Bash', status, input: JSON.stringify({ command }), output: '' }), minute);
const plain = async text => '<p>' + text + '</p>';

test('only the last turn counts, and each sentence owns the tools that follow it', () => {
  const steps = turnSteps([row(1, 'user', 'old', 0), row(2, 'assistant', 'old answer', 1), row(3, 'user', 'check totals', 2),
    tool(4, 3, 'ls'), row(5, 'assistant', 'The total is wrong', 4), tool(6, 5, 'npm run build'), tool(7, 6, 'git push')]);
  assert.deepEqual(steps.map(step => [step.text, step.tools.length]), [['', 1], ['The total is wrong', 2]]);
});

test('the sentence still being written is the newest step, once', () => {
  const rows = [row(1, 'user', 'go', 0), row(2, 'assistant', 'Looking', 1)];
  assert.deepEqual(turnSteps(rows, { text: 'Found it', at: 9 }).map(step => step.text), ['Looking', 'Found it']);
  assert.deepEqual(turnSteps(rows, { text: 'Looking ', at: 9 }).map(step => step.text), ['Looking']);
});

test('a turn with nothing said yet still shows when it started', () => {
  assert.equal(turnSteps([row(1, 'user', 'go', 0)]).length, 1);
  assert.deepEqual(turnSteps([]), []);
});

test('a long reply keeps its opening and leaves cards and the rest to the conversation', () => {
  assert.equal(shortText('Done.'), 'Done.');
  assert.equal(shortText('Done.\n\n```html\n<b>card</b>\n```\n\nMore'), 'Done. …');
  assert.equal(shortText(['First.', 'x'.repeat(280), 'y'.repeat(280)].join('\n\n')), 'First.\n\n' + 'x'.repeat(280) + ' …');
  assert.ok(shortText('word '.repeat(500)).length <= 602);
});

test('newest first, each with what it ran and how long it took', async () => {
  const steps = turnSteps([row(1, 'user', 'go', 0), row(2, 'assistant', 'Looking', 1), tool(3, 2, 'ls'), row(4, 'assistant', 'Fixing', 5)]);
  const html = await stepsHtml(steps, true, Date.UTC(2027, 0, 1, 12, 7), plain);
  assert.ok(html.indexOf('Fixing') < html.indexOf('Looking'));
  assert.match(html, /data-active[^]*Fixing[^]*data-step-since[^>]*>2m 0s/);
  assert.match(html, /Looking[^]*4m 0s/);
  assert.doesNotMatch(html, /0 calls/);
  assert.doesNotMatch(await stepsHtml(steps, false, 0, plain), /data-active|data-step-since/);
});
