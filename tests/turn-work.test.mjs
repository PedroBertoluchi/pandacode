import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnAgents } from '../src/turn-agents.ts';
import { offerProgress } from '../src/inspector-tabs.ts';
import { plainLine, turnWork } from '../src/turn-work.ts';
import { workHtml } from '../src/turn-work-view.ts';

const agent = (id, name, status, startedAt, updatedAt, more = {}) => ({ id, parentId: null, name, prompt: '', status, response: '', tools: [], startedAt, updatedAt, ...more });
const call = (id, name, output, input = {}) => ({ id, name, status: 'completed', input: JSON.stringify(input, null, 2), output });
const bash = (description, status = 'completed') => ({ id: 'x', name: 'Bash', status, input: JSON.stringify({ command: 'x', description }, null, 2), output: '' });
const resumed = id => JSON.stringify({ success: true, message: 'Resuming agent', resumedAgentId: id });
const view = (works, more = {}) => workHtml(works, { request: 'check the totals', sessionId: 's', now: 1000, running: true, needsYou: 0, allOpen: false, ...more });

test('an agent resumed after a restart is one row, under its name, with its real activity', () => {
  const agents = [
    agent('old:t1', 'Fix the totals', 'stopped', 1, 5),
    agent('new:t2', 'Fix the totals', 'running', 100, 100),
    agent('new:t1', 'Subagent', 'running', 101, 400, { response: 'Found it.', tools: [bash('Run the tests')] }),
  ];
  const works = turnWork(agents, [call('new:t2', 'SendMessage', resumed('a1b2'), { message: 'Also check\ntax' })], 50);
  assert.equal(works.length, 1);
  assert.deepEqual([works[0].id, works[0].name, works[0].state, works[0].doing, works[0].updatedAt], ['new:t1', 'Fix the totals', 'running', 'Run the tests', 400]);
});

test('two agents that only share a name stay two rows', () => {
  const launched = id => 'Async agent launched successfully. agentId: ' + id;
  const agents = ['t1', 't2'].map((id, index) => agent('r:' + id, 'Explore', 'running', 10 + index, 20, { prompt: 'Look at ' + id, tools: [bash('Read ' + id)] }));
  const works = turnWork([...agents, agent('r:t3', 'Explore', 'completed', 30, 40, { response: resumed('bbb') })], [call('r:t1', 'Agent', launched('aaa')), call('r:t2', 'Agent', launched('bbb')), call('r:t3', 'SendMessage', resumed('bbb'))], 0);
  assert.deepEqual(works.map(work => [work.id, work.state]), [['r:t1', 'running'], ['r:t2', 'done']]);
});

test('an agent cut at its turn limit is not reported as done', () => {
  const [work] = turnWork([agent('r:t', 'Build', 'completed', 1, 2, { response: 'NOTE: this agent stopped at its 80-turn limit before finishing. It had produced no report.' })], [], 0);
  assert.equal(work.state, 'early');
  assert.match(view([work]), /1 stopped[^]*Stopped before finishing/);
});

test('a reviewer verdict is read only where a paragraph opens with it', () => {
  const state = response => turnWork([agent('r:t', 'Review', 'completed', 1, 2, { response })], [], 0)[0].state;
  assert.equal(state('Reading.\n\n**VEREDITO: APROVADO** with no findings'), 'approved');
  assert.equal(state('APPROVED before.\n\nREJECTED: the total is wrong'), 'rejected');
  assert.equal(state('## Veredito: REPROVADO\n\n- total errado'), 'rejected');
  assert.equal(state('## Rejected alternatives\n\nNone was worth it.'), 'done');
  assert.equal(state('Approved.'), 'approved');
  for (const text of ['NOT APPROVED', 'Verdict: NOT APPROVED', 'Veredito final: REPROVADO', 'Final verdict: REJECTED', 'Veredito — REPROVADO', 'COMMIT: abc\nVEREDITO: REPROVADO\nTotals are wrong.']) assert.equal(state(text), 'rejected');
  assert.equal(state('Veredito: NÃO APROVADO'), 'rejected');
  assert.equal(state('Fixed what the reviewer had REPROVADO.'), 'done');
});

test('a line keeps the sentence and drops commits, folders and markup', () => {
  assert.equal(plainLine('Ready at commit `f60f03b683a4d5cb8ea8e3b884ee755cc01200b1`, see **C:/Users/me/work/report.md**.'), 'Ready, see report.md.');
  for (const text of ['Rodei de 10/12/2026 e deu certo.', 'Cobertura TCP/IP/UDP ok.', 'Veja https://github.com/o/r/pull/1470 agora.', 'Ainda não fiz o commit.']) assert.equal(plainLine(text), text);
  const started = performance.now();
  for (const text of ['A', ' ', '\n', 'a/', 'f1'].map(part => part.repeat(128 * 1024))) plainLine(text);
  assert.ok(performance.now() - started < 200);
  assert.ok(plainLine('word '.repeat(200)).length <= 181);
});

test('the headline says whether the user is needed, and silence is shown', () => {
  const quiet = { id: 'a', name: 'Slow', state: 'running', startedAt: 0, updatedAt: 0, text: '', asked: false, doing: '' };
  assert.match(view([quiet], { now: 12 * 60_000 }), /Nothing needs you[^]*1 quiet[^]*No news for 12m/);
  assert.doesNotMatch(view([quiet], { now: 12 * 60_000 }), /1 working/);
  assert.match(view([quiet], { needsYou: 1 }), /data-waiting>1 waiting for you/);
  assert.match(view([quiet], { running: false }), /1 still working/);
  assert.match(view([{ ...quiet, state: 'early' }], { running: false }), /Finished, 1 stopped early/);
  assert.match(view([], { running: false, ending: 'Failed' }), />Failed</);
  assert.doesNotMatch(view([{ ...quiet, name: '<img src=x>', text: '<script>' }]), /<img|<script/);
});

test('agents are listed once, then kept current by their own events', async () => {
  const row = agent('r:t', 'Build', 'running', 1, 2);
  let lists = 0, reads = 0;
  const agents = createTurnAgents({ list: async () => { lists++; return [{ ...row, tools: undefined }]; }, full: async () => { reads++; return { ...row, tools: [bash('Run')] }; } });
  assert.equal((await agents.load('s', 0))[0].tools.length, 1);
  agents.receive('s', { ...row, updatedAt: 3, tools: [bash('Run'), bash('Check')] });
  agents.receive('other', { ...row, updatedAt: 9, tools: [] });
  assert.equal((await agents.load('s', 0))[0].tools.length, 2);
  assert.deepEqual([lists, reads], [1, 1]);
  agents.receive('s', { id: 'r:t', partial: true });
  assert.equal((await agents.load('s', 0))[0].tools.length, 2);
  assert.equal(lists, 2);
});

test('Progress is offered once, and stays closed after the user closes it', () => {
  const store = entries => { const saved = new Map(entries); return { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) }; };
  const storage = store([['pandacode.inspector.tabs', '{}']]), fresh = store([]);
  assert.deepEqual(offerProgress(fresh, { open: ['changes'], selected: 'changes' }), { open: ['changes'], selected: 'changes' });
  assert.deepEqual(offerProgress(storage, { open: ['changes'], selected: 'changes' }), { open: ['changes', 'time'], selected: 'time' });
  assert.deepEqual(offerProgress(storage, { open: ['changes'], selected: 'changes' }), { open: ['changes'], selected: 'changes' });
});

test('an agent whose name is known nowhere is called by what it was asked', () => {
  const [work] = turnWork([agent('r:t', 'Subagent', 'running', 1, 2, { prompt: 'Review the invoice page\nDetails' })], [], 0);
  assert.equal(work.name, 'Review the invoice page');
});

test('a run that ends while the agents are being listed is listed again', async () => {
  let release, status = 'running', lists = 0;
  const row = () => agent('r:t', 'Build', status, 1, status === 'running' ? 2 : 3);
  const agents = createTurnAgents({ list: async () => { lists++; const rows = [row()]; if (lists === 1) await new Promise(resolve => { release = resolve; }); return rows; }, full: async () => row() });
  const first = agents.load('s', 0);
  status = 'completed'; agents.stale('s'); release(); await first;
  assert.equal((await agents.load('s', 0))[0].status, 'completed');
});

test('an agent that does not describe its step shows the kind of work or the file', () => {
  const doing = (name, input) => turnWork([agent('r:t', 'Build', 'running', 1, 2, { tools: [{ id: 'x', name, status: 'running', input: JSON.stringify(input, null, 2), output: '' }] })], [], 0)[0].doing;
  assert.equal(doing('Bash', { command: 'cd /work && npm test\nnpm run build' }), 'Running tests');
  assert.equal(doing('Bash', { command: "python - <<'EOF'" }), '');
  assert.equal(doing('Read', { file_path: '/work/src/app.ts' }), 'Reading app.ts');
});

test('a count is never read as a heading, and an order is not repeated beside the current step', () => {
  assert.match(plainLine('IMPORTANTES: 0 neste commit, mais 1 antigo'), /^IMPORTANTES: 0 neste/);
  const row = { id: 'r:t', name: 'Build', state: 'running', startedAt: 0, updatedAt: 1, text: 'Good work. Two things', asked: true };
  assert.doesNotMatch(view([{ ...row, doing: 'Running tests' }]), /Two things/);
  assert.match(view([{ ...row, doing: '' }]), /Asked:.*Two things/);
});
