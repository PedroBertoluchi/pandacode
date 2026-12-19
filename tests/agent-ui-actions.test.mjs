import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './bridge' && context.parentURL?.endsWith('/agent-ui-actions.ts')) {
      return { url: 'data:text/javascript,export const call = (...args) => globalThis.agentUiTestBridge.call(...args); export const subscribe = (...args) => globalThis.agentUiTestBridge.subscribe(...args);', shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { connectAgentUiActions } = await import('../src/agent-ui-actions.ts');
hooks.deregister();

async function setup(perform = async request => request.requestId) {
  const seen = [];
  const performed = [];
  let task = 'front';
  let isActive = async () => true;
  let receive;
  const bridge = {
    subscribe(event, listener) {
      assert.equal(event, 'agent-ui-action');
      receive = listener;
      return () => {};
    },
    async call(name, payload) {
      seen.push([name, payload]);
      if (name === 'agent_ui_request_active') return isActive();
      assert.equal(name, 'resolve_agent_ui_action');
    },
  };
  globalThis.agentUiTestBridge = bridge;
  await connectAgentUiActions(() => task, async request => {
    performed.push(request.requestId);
    return perform(request);
  });
  return {
    seen, performed,
    focus(value) { task = value; },
    pending(check) { isActive = check; },
    send(requestId, sessionId = 'front', action = 'read_browser') {
      receive({ requestId, sessionId, action, args: {} });
    },
  };
}

test('background browser, preview and run calls report focus once per request without probing readiness', async () => {
  const ui = await setup();
  for (const action of ['read_browser', 'preview_file', 'run_project']) ui.send(action, 'back', action);
  await setImmediate();
  assert.deepEqual(ui.performed, []);
  assert.equal(ui.seen.length, 3);
  for (const [name, payload] of ui.seen) {
    assert.equal(name, 'resolve_agent_ui_action');
    assert.match(payload.error, /TASK_NOT_VISIBLE/);
    assert.match(payload.error, /Open this task before using its app or browser tools\./);
    assert.match(payload.error, /only after the task is visible/);
  }
  ui.focus('back');
  ui.send('retry', 'back');
  await setImmediate();
  assert.deepEqual(ui.performed, ['retry']);
  assert.deepEqual(ui.seen.slice(-2), [
    ['agent_ui_request_active', { requestId: 'retry' }],
    ['resolve_agent_ui_action', { requestId: 'retry', result: 'retry' }],
  ]);
});

test('focus lost during readiness check still prevents the operation', async () => {
  const ui = await setup();
  let checked;
  ui.pending(() => new Promise(resolve => { checked = resolve; }));
  ui.send('switched');
  await setImmediate();
  ui.focus('back');
  checked(true);
  await setImmediate();
  assert.deepEqual(ui.performed, []);
  assert.match(ui.seen.at(-1)[1].error, /TASK_NOT_VISIBLE/);
});

test('expired work remains silent and visible requests remain serialized', async () => {
  let finish;
  const ui = await setup(request => request.requestId === 'first'
    ? new Promise(resolve => { finish = resolve; })
    : request.requestId);
  ui.pending(async () => false);
  ui.send('expired');
  await setImmediate();
  assert.deepEqual(ui.seen, [['agent_ui_request_active', { requestId: 'expired' }]]);
  ui.pending(async () => true);
  ui.send('first');
  ui.send('second');
  await setImmediate();
  assert.deepEqual(ui.performed, ['first']);
  finish('first');
  await setImmediate();
  assert.deepEqual(ui.performed, ['first', 'second']);
  assert.deepEqual(ui.seen.at(-1), ['resolve_agent_ui_action', { requestId: 'second', result: 'second' }]);
});
