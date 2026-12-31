/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bot, TaskSummary } from '../src/connect/types.ts';
import { botRows, branchFits, computerSummary, emptyCopy, filterInbox, inboxItems, inboxLoading, inboxSections, listProblems, liveSignature, needsYouCount, platformName, runClockStart, SETTLED_MS, stillUpdating, type InboxInput } from '../src/store/inbox.ts';
import { idleLive } from '../src/store/reduce.ts';

const NOW = 1_800_000_000_000;
const task = (sessionId: string, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  sessionId, title: sessionId, status: 'idle', projectId: 'p', projectName: 'web', provider: 'claude', model: 'default',
  effort: null, mode: 'ask', pinned: false, updatedAt: NOW - 60_000, lastPromptAt: null, ...extra,
});
const HOSTS = [{ id: 'mac', name: 'Studio', online: true }, { id: 'air', name: 'Air', online: false }];
const sections = (tasks: Record<string, TaskSummary[]>) => {
  const lists: InboxInput['tasks'] = Object.fromEntries(Object.entries(tasks).map(([id, list]) => [id, { tasks: list, projects: [] }]));
  return inboxSections({ hosts: HOSTS, tasks: lists, live: {}, snoozed: {}, pins: {}, outbox: [], now: NOW });
};
const bot = (id: string) => ({ id, name: id }) as Bot;

test('the computer filter keeps an offline host\'s cached rows and its bots only', () => {
  const inbox = sections({ mac: [task('a')], air: [task('b')] });
  const bots = botRows(HOSTS, { mac: [bot('m')], air: [bot('n')] }, {});
  const shown = filterInbox(inbox, bots, { computer: 'air' });
  assert.deepEqual(shown.inbox.recent.map(r => r.task.sessionId), ['b']);
  assert.deepEqual(shown.bots.map(r => r.bot.id), ['n']);
  // Search and computer combine; no filter hands back the same objects.
  assert.equal(filterInbox(inbox, bots, { computer: 'mac', query: 'Air' }).inbox.recent.length, 0);
  assert.equal(filterInbox(inbox, bots, { query: '  ' }).inbox, inbox);
});

test('project folders include old stopped tasks and can be collapsed', () => {
  const inbox = sections({ mac: [task('a'), task('b'), task('old', { status: 'stopped', updatedAt: NOW - SETTLED_MS - 1 })] });
  const open = inboxItems(inbox, [], {});
  const folder = open.find(i => i.type === 'head');
  assert.equal(folder?.section, 'project');
  assert.equal(folder?.count, 3);
  assert.deepEqual(open.slice(1).map(i => i.type === 'row' && [i.key, i.first, i.last]), [
    ['mac/a', true, false], ['mac/b', false, false], ['mac/old', false, true],
  ]);
  assert.deepEqual(inboxItems(inbox, [], { 'project/mac/p': false }).map(i => i.key), ['h/project/mac/p']);
  assert.equal(inboxItems(inbox, [], 'all').at(-1)?.key, 'mac/old');
});

test('project names stay in desktop order when activity changes', () => {
  const first = task('first', { projectId: 'p10', projectName: 'Projeto 10', status: 'running' });
  const stopped = task('stopped', { projectId: 'p2', projectName: 'Projeto 2', status: 'stopped', updatedAt: NOW - SETTLED_MS - 1 });
  const chat = task('chat', { chat: true });
  const keys = (rows: TaskSummary[]) => inboxItems(sections({ mac: rows }), [], {}).filter(i => i.type === 'head').map(i => i.key);
  const expected = ['h/project/mac/p2', 'h/project/mac/p10', 'h/chats'];
  assert.deepEqual(keys([first, stopped, chat]), expected);
  assert.deepEqual(keys([{ ...first, status: 'stopped' }, { ...stopped, status: 'running', updatedAt: NOW }, chat]), expected);
});

test('active rows within a project follow the desktop start order', () => {
  const inbox = sections({ mac: [
    task('older', { status: 'waiting', lastPromptAt: NOW - 200_000, pending: [{ kind: 'approval', requestId: 'approval', text: 'Approve the task' }] }),
    task('newer', { status: 'running', lastPromptAt: NOW - 10_000 }),
  ] });
  assert.deepEqual(inboxItems(inbox, [], {}).filter(i => i.type === 'row').map(i => i.key), ['mac/newer', 'mac/older']);
});

test('both project and chat summaries retain unmeasured active rows', () => {
  const runTiming = { startedAt: NOW - 3000, phase: 'tool', totalMs: 3000, toolMs: 2000, modelMs: 1000, decisionMs: 0 };
  const inbox = sections({ mac: [
    task('project-timed', { status: 'running', runTiming }),
    task('project-unmeasured', { status: 'running' }),
    task('chat-timed', { chat: true, status: 'running', runTiming }),
    task('chat-unmeasured', { chat: true, status: 'running' }),
  ] });
  const headings = inboxItems(inbox, [], {}).flatMap(i => i.type === 'head'
    ? [[i.key, i.timed?.map(row => row.task.sessionId)]]
    : []);
  assert.deepEqual(headings, [
    ['h/project/mac/p', ['project-timed', 'project-unmeasured']],
    ['h/chats', ['chat-timed', 'chat-unmeasured']],
  ]);
});

test('Updating only while a list can arrive', () => {
  const cached = { mac: { cachedAt: 1 } };
  assert.equal(stillUpdating(cached, [{ id: 'mac', online: true, host: true }], true), true);
  assert.equal(stillUpdating(cached, [{ id: 'mac', online: true, host: false }], true), false);
  assert.equal(stillUpdating(cached, [{ id: 'mac', online: false, host: true }], true), false);
  assert.equal(stillUpdating(cached, [{ id: 'mac', online: true, host: true }], false), false);
});

test('an inbox is loading until presence and every online host\'s first list arrive', () => {
  assert.equal(inboxLoading(0, [], {}, {}), true);
  assert.equal(inboxLoading(1, [], {}, {}), false);
  assert.equal(inboxLoading(2, HOSTS, {}, {}), true);
  assert.equal(inboxLoading(2, HOSTS, { mac: { tasks: [], projects: [] } }, {}), false);
  assert.equal(inboxLoading(2, HOSTS, {}, { mac: { message: 'no', at: 1 } }), false);
});

test('load errors name the computer and clear on a newer list or going offline', () => {
  const errors = { mac: { message: 'Timed out', at: 100 }, air: { message: 'Timed out', at: 100 } };
  assert.deepEqual(listProblems(errors, HOSTS, { mac: { loadedAt: 50 } }), ['Studio: Timed out']);
  assert.deepEqual(listProblems(errors, HOSTS, { mac: { loadedAt: 150 } }), []);
});

test('empty copy', () => {
  assert.equal(emptyCopy([], {}).title, 'No computers yet');
  assert.equal(emptyCopy(HOSTS.slice(1), {}).title, 'Air is offline');
  assert.equal(emptyCopy(HOSTS, { computer: 'air' }).title, 'No tasks on Air');
  assert.equal(emptyCopy(HOSTS, { query: 'x' }).title, 'No matching tasks');
  assert.equal(emptyCopy(HOSTS, {}).title, 'No tasks yet');
});

test('a prompt during a run does not restart its clock', () => {
  assert.equal(runClockStart({ startedAt: 5 }, { runStartedAt: 7, lastPromptAt: 9 }), 5);
  assert.equal(runClockStart(undefined, { runStartedAt: 7, lastPromptAt: 9 }), 7);
  assert.equal(runClockStart({}, { lastPromptAt: 9 }), 9);
  assert.equal(runClockStart(undefined, undefined), undefined);
});

test('the live signature ignores new events and reuses unchanged entries', () => {
  const live = { ...idleLive(), status: 'running' as const };
  const tasks = { mac: { tasks: [task('a')] } };
  const before = liveSignature({ 'mac/a': live }, tasks);
  assert.equal(liveSignature({ 'mac/a': { ...live, lastEventAt: NOW } }, tasks), before);
  assert.notEqual(liveSignature({ 'mac/a': { ...live, status: 'waiting' } }, tasks), before);
  // Same Live and list: the second call must not read the list again.
  let reads = 0;
  const list = { get tasks() { reads += 1; return [task('a')]; } };
  const once = { ...live };
  liveSignature({ 'mac/a': once }, { mac: list });
  liveSignature({ 'mac/a': once }, { mac: list });
  assert.equal(reads, 1);
});

test('platforms and computer summaries read as words', () => {
  assert.equal(platformName('macos'), 'macOS');
  assert.equal(platformName('plan9'), 'plan9');
  const inbox = sections({ mac: [task('r', { status: 'running' }), task('f', { status: 'failed' })], air: [task('a')] });
  assert.equal(computerSummary(inbox, 'mac'), '1 running · 1 to review');
  assert.equal(computerSummary(inbox, 'air'), '1 task');
  assert.equal(computerSummary(inbox, 'none'), '');
});

test('a branch chip shows only when the meta line has room for it', () => {
  const parts = { status: '9m', statusIcon: false, branch: 'docs/relay', project: 'pandacode' };
  assert.equal(branchFits(parts, 298), true);
  assert.equal(branchFits({ ...parts, status: 'Limited until 03:29', statusIcon: true, project: 'pandacode-web', branch: 'i18n/settings', computer: 'Mac Studio' }, 298), false);
  assert.equal(branchFits(parts, 298, 3), false);
});

test('project ids on different computers are distinct and name their computer once', () => {
  const inbox = sections({ mac: [task('f', { status: 'failed' }), task('a')], air: [task('b')] });
  const items = inboxItems(inbox, [], {});
  assert.deepEqual(items.flatMap(i => i.type === 'head' ? [[i.key, i.computer]] : []), [
    ['h/project/air/p', 'Air'], ['h/project/mac/p', 'Studio'],
  ]);
  assert.deepEqual(items.flatMap(i => i.type === 'row' ? [[i.key, i.showComputer]] : []), [
    ['air/b', false], ['mac/f', false], ['mac/a', false],
  ]);
  const solo = inboxItems(sections({ mac: [task('f', { status: 'failed' }), task('a')] }), [], {});
  assert.ok(solo.every(i => (i.type === 'head' ? i.computer === undefined : !i.showComputer)));
});

test('only unsnoozed questions and approvals count in the tab badge', () => {
  const lists = { mac: { tasks: [task('f', { status: 'failed' }), task('q', { status: 'waiting', pending: [{ kind: 'input_request', requestId: 'q', text: 'Which one?' }] }),
    task('s', { status: 'waiting', pending: [{ kind: 'approval', requestId: 's', text: 'Continue?' }] }), task('a')], projects: [] } };
  const inbox = inboxSections({ hosts: HOSTS, tasks: lists, live: {}, snoozed: { 'mac/s': NOW + 1000 }, pins: {}, outbox: [], now: NOW });
  assert.equal(needsYouCount(inbox), 1);
  assert.equal(needsYouCount(sections({})), 0);
});
