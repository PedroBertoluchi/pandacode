import assert from 'node:assert/strict';
import test from 'node:test';
import { inboxHosts, inboxSections, needsYouCount, removeTaskDecision, type InboxInput } from '../src/store/inbox.ts';
import { acceptTiming, phaseTone, projectActivity, splitSeconds, timesAt } from '../src/store/run-timing.ts';
import { applyEvent, ended, fromList, fromSubscribe, idleLive, staleSubscription, withFinishedTiming } from '../src/store/reduce.ts';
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

test('the running phase is yellow for a tool and blue for the agent', () => {
  assert.equal(phaseTone('tool'), 'warning');
  assert.equal(phaseTone('model', 'Bash'), 'info');
  assert.equal(phaseTone('decision'), 'team');
  assert.equal(phaseTone('other'), 'muted');
  assert.equal(phaseTone(undefined, 'Bash'), 'warning');
  assert.equal(phaseTone(undefined), 'info');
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

test('offline presence retains only known computers with cached tasks', () => {
  const device = { id: 'pc', name: 'PC', platform: 'windows', current: false, online: false, host: false, publicKey: '', lastSeen: startedAt };
  const approval = { requestId: 'a', text: 'Continue?', kind: 'approval' };
  const tasks = { pc: { tasks: [task('a', 'waiting', [approval])], projects: [] } };
  const hosts = inboxHosts([device, { ...device, id: 'unlisted' }], tasks);
  const view = inboxSections({ hosts, tasks, live: {}, snoozed: {}, pins: {}, outbox: [], now: startedAt + 1 });
  assert.equal(needsYouCount(view), 1);
  assert.equal(view.needs[0].online, false);
  assert.deepEqual(inboxHosts([{ ...device, current: true }], tasks), []);
  assert.deepEqual(inboxHosts([{ ...device, online: true }], tasks), []);
  assert.deepEqual(inboxHosts([], tasks), []);
});

test('only confirmed requests count as Needs you, even when the host disconnects', () => {
  const approval = { requestId: 'a', text: 'Continue?', kind: 'approval' };
  const question = { requestId: 'q', text: 'Which branch?', kind: 'input_request' };
  const tasks = [task('tool', 'running'), task('ask', 'waiting', [question]), task('confirm', 'waiting', [approval]),
    task('missing', 'waiting'), task('failed', 'failed')];
  const view = inbox(tasks);
  assert.equal(needsYouCount(view), 2);
  assert.deepEqual(view.needs.map(row => row.task.sessionId), ['ask', 'confirm']);
  assert.deepEqual(view.attention.map(row => row.task.sessionId), ['missing', 'failed']);
  const disconnected = inbox(tasks, {}, false);
  assert.equal(needsYouCount(disconnected), 2);
  assert.deepEqual(disconnected.needs.map(row => [row.task.sessionId, row.online]), [['ask', false], ['confirm', false]]);
  assert.deepEqual(disconnected.attention.map(row => row.task.sessionId), ['tool', 'missing', 'failed']);
  assert.equal(needsYouCount(inbox(tasks, { 'pc/confirm': fromSubscribe(idleLive(), 'running', []) })), 1);
});

test('host clock corrections cannot pin a newer turn to an older snapshot', () => {
  const first = { ...sample, runtimeId: 'host', runNumber: 1, startedAt: startedAt + 3_600_000, phase: 'finished' };
  const next = { ...sample, runtimeId: 'host', runNumber: 2 };
  const question = { requestId: 'q', text: 'Which branch?', kind: 'input_request' };
  const previous = fromSubscribe(idleLive(), 'idle', [], { runTiming: first });
  const waiting = fromList(previous, 'waiting', [question], { runTiming: next })!;
  assert.deepEqual(waiting.inputs, [question]);
  assert.equal(waiting.timing?.startedAt, next.startedAt);
  assert.equal(fromSubscribe(waiting, 'idle', [], { runTiming: first }), waiting);
  const ended = fromSubscribe(waiting, 'idle', [], { runTiming: { ...next, phase: 'finished', totalMs: next.totalMs + 1 } });
  assert.equal(ended.status, 'idle');
  assert.equal(ended.timing?.phase, 'finished');
  const restarted = fromSubscribe(ended, 'waiting', [question], { runTiming: { ...next, runtimeId: 'restarted', runNumber: 1 } });
  assert.deepEqual(restarted.inputs, [question]);
  assert.equal(restarted.timing?.runtimeId, 'restarted');
  assert.equal(withFinishedTiming(restarted, { runTiming: { ...next, phase: 'finished' } }), undefined);
  assert.equal(withFinishedTiming(restarted, { runTiming: { ...sample, startedAt: first.startedAt, phase: 'finished' } }), undefined);
  assert.equal(staleSubscription(ended, restarted, { runTiming: next }), true);
  assert.equal(staleSubscription(ended, restarted, {}), true);
  assert.equal(staleSubscription(ended, restarted, { runTiming: restarted.timing }), false);
  const replayed = applyEvent(restarted, { sessionId: 't', kind: 'run_timing', text: '', data: next });
  assert.equal(replayed, restarted);
  const legacy = fromSubscribe(idleLive(), 'idle', [], { runTiming: { ...sample, startedAt: first.startedAt, phase: 'finished' } });
  const upgraded = fromList(legacy, 'waiting', [question], { runTiming: next })!;
  assert.deepEqual(upgraded.inputs, [question]);
});

test('a decision snapshot for the current turn can be newer than its clock sample', () => {
  const clock = { ...sample, runtimeId: 'host', runNumber: 1 };
  const approval = { requestId: 'a', text: 'Continue?', kind: 'approval' };
  const waiting = fromSubscribe(idleLive(), 'waiting', [approval], { runTiming: { ...clock, totalMs: 13_000 } });
  const answered = fromList(waiting, 'running', [], { runTiming: clock })!;
  assert.equal(answered.status, 'running');
  assert.deepEqual(answered.approvals, []);
  assert.equal(answered.timing?.totalMs, 13_000);
});

test('new list snapshots reconcile decisions before the task is subscribed', () => {
  const waiting = { ...sample, totalMs: 14_000, decisionMs: 4_000 };
  const running = fromSubscribe(idleLive(), 'running', [], { runTiming: { ...sample, phase: 'tool' } });
  const question = { requestId: 'q', text: 'Which branch?', kind: 'input_request' };
  const asked = fromList(running, 'waiting', [question], { runTiming: waiting })!;
  assert.equal(asked.status, 'waiting');
  assert.deepEqual(asked.inputs, [question]);
  const answered = fromList(asked, 'running', [], { runTiming: { ...waiting, totalMs: 15_000, phase: 'tool' } })!;
  assert.equal(answered.status, 'running');
  assert.deepEqual(answered.inputs, []);
  assert.equal(fromList(answered, 'waiting', [question], { runTiming: waiting }), answered);
});

test('a lightweight row keeps the form for the same pending question only', () => {
  const data = { questions: [{ id: 'branch', options: [{ label: 'main' }] }] };
  const request = { kind: 'input_request', requestId: 'q', text: 'Which branch?' };
  const live = applyEvent(idleLive(), { ...request, sessionId: 't', data });
  const listed = fromList(live, 'waiting', [request])!;
  assert.deepEqual(listed.inputs[0].data, data);
  const next = fromList(listed, 'waiting', [{ ...request, requestId: 'new' }])!;
  assert.deepEqual(next.inputs, [{ ...request, requestId: 'new' }]);
});

test('a list confirming an answer clears the previous waiting activity', () => {
  const started = fromSubscribe(idleLive(), 'running', [], { runTiming: { ...sample, phase: 'model' } });
  const asked = applyEvent(started, { sessionId: 't', kind: 'input_request', requestId: 'q', text: 'Which branch?' });
  assert.equal(asked.activity, 'Waiting for your answer');
  const answered = fromList(asked, 'running', [], { runTiming: { ...sample, totalMs: 13_000, phase: 'model' } })!;
  assert.equal(answered.status, 'running');
  assert.equal(answered.activity, 'Continuing task');
});

test('an old end cannot clear a newer question through a list or subscription', () => {
  const question = { requestId: 'q', text: 'Continue?', kind: 'input_request' };
  const live = fromSubscribe(idleLive(), 'waiting', [question], { runTiming: sample });
  const prior = { ...sample, startedAt: startedAt - 20_000, phase: 'finished' };
  assert.equal(fromList(live, 'idle', [], { runTiming: prior }), live);
  assert.equal(fromSubscribe(live, 'idle', [], { runTiming: prior }), live);
  assert.equal(fromList(idleLive(), 'idle', [], { runTiming: sample })?.status, 'idle');
});

test('the first timing event of a new turn retires the last account limit', () => {
  const limited = ended(applyEvent(idleLive(), { sessionId: 't', kind: 'limited', text: 'limit' }), 'failed');
  const restarted = applyEvent(limited, { sessionId: 't', kind: 'run_timing', text: '',
    data: { startedAt, phase: 'other', totalMs: 0, toolMs: 0, modelMs: 0, decisionMs: 0 } });
  assert.equal(restarted.status, 'running');
  assert.equal(restarted.startedAt, startedAt);
  assert.equal(restarted.limited, undefined);
  assert.equal(ended(restarted, 'idle').limited, undefined);
});

test('a late cancellation only removes the matching request from the current turn', () => {
  const approval = { kind: 'approval', requestId: 'same', text: 'Continue?' };
  const question = { kind: 'input_request', requestId: 'same', text: 'Which branch?' };
  const live = fromSubscribe(idleLive(), 'waiting', [approval, question]);
  const cancellation = { sessionId: 't', kind: 'approval_cancelled', requestId: 'same', text: '' };
  const after = applyEvent(live, cancellation);
  assert.deepEqual(after.inputs, [question]);
  assert.equal(after.status, 'waiting');
  assert.equal(applyEvent(ended(after, 'failed'), cancellation).status, 'failed');
});

test('an accepted answer also retires the matching task-list entry', () => {
  const approval = { kind: 'approval', requestId: 'same', text: 'Continue?' };
  const question = { kind: 'input_request', requestId: 'same', text: 'Which branch?' };
  const tasks = { pc: { tasks: [task('t', 'waiting', [approval, question])], projects: [] } };
  const confirmed = removeTaskDecision(tasks, 'pc', 't', 'input_request', 'same');
  assert.deepEqual(confirmed.pc?.tasks[0].pending, [approval]);
  assert.deepEqual(tasks.pc.tasks[0].pending, [approval, question]);
  assert.equal(removeTaskDecision(confirmed, 'pc', 't', 'input_request', 'same'), confirmed);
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

test('sub-minute timing breakdown sums to the displayed total and attributes remainder to Other', () => {
  assert.deepEqual(splitSeconds({ toolMs: 3_100, modelMs: 1_000, decisionMs: 32_000, otherMs: 900, totalMs: 37_000 }), {
    tool: 3, model: 1, decision: 32, other: 1, total: 37,
  });
  assert.deepEqual(splitSeconds({ toolMs: 3_000, modelMs: 1_000, decisionMs: 32_000, otherMs: 200, totalMs: 36_200 }), {
    tool: 3, model: 1, decision: 32, other: 0, total: 36,
  });
  assert.deepEqual(splitSeconds({ toolMs: 3_400, modelMs: 1_400, decisionMs: 32_200, otherMs: 0, totalMs: 37_000 }), {
    tool: 4, model: 1, decision: 32, other: 0, total: 37,
  });
});
