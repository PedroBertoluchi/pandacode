import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnSteps, shortText, stepsHtml, turnSteps } from '../src/turn-steps.ts';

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
  assert.equal(html.split('<span>Now</span>').length, 2);
  assert.doesNotMatch(html, /0 calls/);
  assert.doesNotMatch(await stepsHtml(steps, false, 0, plain), /data-active|data-step-since/);
});

const settle = async () => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)); };
function panel(page) {
  const state = { open: true, id: 'a', html: '', reads: 0 };
  const view = createTurnSteps({ page: (...args) => { state.reads++; return page(...args); }, live: () => undefined, needsYou: () => 0, ending: () => undefined, agents: async () => [], running: () => false, format: plain,
    target: () => state.open ? { element: { querySelector: () => null }, work: { querySelector: () => null, work: true }, sessionId: state.id } : undefined, paint: (element, html) => { if (element.work) state.work = html; else state.html = state.work + html; } });
  return { state, view };
}

test('a run that ends while the view is hidden is read again when it comes back', async () => {
  const saved = [row(1, 'user', 'go', 0), row(2, 'assistant', 'Looking', 1)];
  const { state, view } = panel(async () => ({ messages: [...saved], hasOlder: false }));
  view.shown('a'); await settle();
  view.shown('a'); await settle();
  assert.equal(state.reads, 1);
  state.open = false; saved.push(row(3, 'assistant', 'Published', 2)); view.changed('a'); state.open = true;
  view.shown('a'); await settle();
  assert.match(state.html, /Published/);
});

test('a slow read from before switching tasks and back never replaces the newer one', async () => {
  const waiting = [];
  const { state, view } = panel(id => new Promise(resolve => waiting.push([id, resolve])));
  view.shown('a'); state.id = 'b'; view.shown('b'); state.id = 'a'; view.shown('a');
  assert.deepEqual(waiting.map(([id]) => id), ['a', 'b', 'a']);
  waiting[2][1]({ messages: [row(1, 'user', 'go', 0), row(2, 'assistant', 'New', 1)], hasOlder: false }); await settle();
  waiting[0][1]({ messages: [row(1, 'user', 'go', 0), row(2, 'assistant', 'Old', 1)], hasOlder: false }); await settle();
  assert.match(state.html, /New/);
  assert.doesNotMatch(state.html, /Old/);
});

test('a failed read says so, beside the steps already there', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  let fail = false;
  const { state, view } = panel(async () => { if (fail) throw new Error('offline'); return { messages: [row(1, 'user', 'go', 0), row(2, 'assistant', 'Looking', 1)], hasOlder: false }; });
  view.shown('a'); await settle();
  fail = true; view.reopened(); await settle();
  assert.match(state.html, /role="alert"[^]*Looking/);
  fail = false; t.mock.timers.tick(10_000); await settle();
  assert.doesNotMatch(state.html, /role="alert"/);
});

test('a pending update that fires, or a read that ends, while hidden is made up for on return', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = [row(1, 'user', 'go', 0), row(2, 'assistant', 'Looking', 1)];
  let hold;
  const { state, view } = panel(async () => { const messages = [...saved]; if (hold) await hold; return { messages, hasOlder: false }; });
  view.shown('a'); await settle();
  view.changed('a'); state.open = false; saved.push(row(3, 'assistant', 'Fixed', 2));
  t.mock.timers.tick(3_000); await settle();
  state.open = true; view.shown('a'); await settle();
  assert.match(state.html, /Fixed/);

  let release; hold = new Promise(resolve => { release = resolve; });
  saved.push(row(4, 'assistant', 'Published', 3));
  view.changed('a'); t.mock.timers.tick(3_000); await settle();
  state.open = false; hold = undefined; release(); await settle();
  assert.doesNotMatch(state.html, /Published/);
  state.open = true; view.shown('a'); await settle();
  assert.match(state.html, /Published/);
});

test('a conversation with nothing yet says so instead of a blank panel', async () => {
  let release;
  const { state, view } = panel(() => new Promise(resolve => { release = resolve; }));
  view.shown('a'); await settle();
  assert.match(state.html, /Loading steps/);
  state.html = ''; view.reopened(); await settle();
  assert.match(state.html, /Loading steps/);
  release({ messages: [], hasOlder: false }); await settle();
  assert.match(state.html, /Progress shows here once the agent starts/);
});
