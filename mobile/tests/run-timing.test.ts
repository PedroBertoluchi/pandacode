import assert from 'node:assert/strict';
import test from 'node:test';
import { inboxSections, needsYouCount, type InboxInput } from '../src/store/inbox.ts';
import { acceptTiming, projectActivity, timesAt } from '../src/store/run-timing.ts';
import { applyEvent, fromSubscribe, idleLive } from '../src/store/reduce.ts';
import type { TaskSummary } from '../src/connect/types.ts';

const startedAt = 1_000_000;
const sample = { startedAt, totalMs: 12_000, toolMs: 4_000, modelMs: 5_000, decisionMs: 2_000, phase: 'decision' };
const task = (sessionId: string, status: string, pending: TaskSummary['pending'] = []): TaskSummary => ({
  sessionId, status, pending, title: sessionId, projectId: 'p', projectName: 'P', provider: 'codex',
  model: 'default', effort: null, mode: 'standard', pinned: false, updatedAt: startedAt, lastPromptAt: startedAt,
});

test('a late subscription uses the host totals; only the current phase grows', () => {
  const live = fromSubscribe(idleLive(), 'waiting', [], { runTiming: sample }, undefined);
  const timing = live.timing!;
  assert.deepEqual(timesAt(timing, timing.receivedAt + 3_000, true), {
    toolMs: 4_000, modelMs: 5_000, decisionMs: 5_000, otherMs: 1_000, totalMs: 15_000,
  });
  assert.equal(timesAt(timing, timing.receivedAt + 3_000, false).totalMs, 12_000);
  const finished = applyEvent(live, { kind: 'run_timing', sessionId: 't', text: '',
    data: { ...sample, totalMs: 15_000, decisionMs: 5_000, phase: 'finished' } }, timing.receivedAt + 4_000);
  assert.equal(timesAt(finished.timing!, timing.receivedAt + 20_000, true).totalMs, 15_000);
  assert.equal(finished.lastEventAt, live.lastEventAt);
});

test('timing snapshots reject invalid or older data, and a new turn restarts the counters', () => {
  const current = acceptTiming(undefined, sample, 50);
  assert.ok(current);
  assert.equal(acceptTiming(current, { ...sample, toolMs: 90_000 }, 60), current);
  assert.equal(acceptTiming(current, { ...sample, startedAt: startedAt - 1 }, 60), current);
  assert.equal(acceptTiming(current, { ...sample, totalMs: 11_500 }, 60), current);
  assert.equal(acceptTiming(current, sample, 60), current);
  const next = acceptTiming(current, { startedAt: startedAt + 15_000, toolMs: 0, modelMs: 0, decisionMs: 0, totalMs: 0, phase: 'other' }, 65);
  assert.equal(next?.totalMs, 0);
  assert.equal(next?.phase, 'other');
});

function inbox(tasks: TaskSummary[], live: InboxInput['live'] = {}, online = true) {
  return inboxSections({ hosts: [{ id: 'pc', name: 'PC', online }], tasks: { pc: { tasks, projects: [] } },
    live, snoozed: {}, pins: {}, outbox: [], now: startedAt + 1 });
}

test('only confirmed requests count as Needs you on an online computer', () => {
  const approval = { requestId: 'a', text: 'Continue?', kind: 'approval' };
  const question = { requestId: 'q', text: 'Which branch?', kind: 'input_request' };
  const tasks = [task('tool', 'running'), task('ask', 'waiting', [question]), task('confirm', 'waiting', [approval]),
    task('missing', 'waiting'), task('failed', 'failed')];
  const view = inbox(tasks);
  assert.equal(needsYouCount(view), 2);
  assert.deepEqual(view.needs.map(row => row.task.sessionId), ['ask', 'confirm']);
  assert.deepEqual(view.attention.map(row => row.task.sessionId), ['missing', 'failed']);
  assert.equal(needsYouCount(inbox(tasks, {}, false)), 0);
  assert.equal(needsYouCount(inbox(tasks, { 'pc/confirm': fromSubscribe(idleLive(), 'running', []) })), 1);
});

test('project counters include one run per task, with coverage and separate computers', () => {
  const timing = acceptTiming(undefined, sample, 0)!;
  const view = inbox([task('known', 'running'), task('unknown', 'running')], {
    'pc/known': { ...idleLive(), status: 'running', timing },
  });
  const row = view.running[0];
  const groups = projectActivity([...view.running, row, { ...row, key: 'pc2/known', deviceId: 'pc2', computer: 'PC2', online: false }], 2000);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(p => [p.computer, p.measured, p.count, p.times.totalMs]), [
    ['PC', 1, 2, 14_000], ['PC2', 1, 1, 12_000],
  ]);
});
