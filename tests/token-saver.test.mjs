import test from 'node:test';
import assert from 'node:assert/strict';

const memory = new Map();
globalThis.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, String(value)), removeItem: key => memory.delete(key) };
const { COMPARE_MIN_REPLIES, PACKS, REMIND_EVERY, comparison, contextFor, defaults, estimate, guidance, hookRunsRtk, noteUsage, packAvailable, packEnabled, readsImagePages, savedPrefs, setDefaults, setPackEnabled, suggestion, threadSaver, updateThread, usedSince } = await import('../src/token-saver.ts');
const { TOOL_IDS } = await import('../src/saver-tools.ts');

/** Every known tool, with the named ones present and versioned. */
const CATALOG = {
  rtk: { name: 'RTK', install: 'brew install rtk', installable: true },
  gortex: { name: 'Gortex', install: 'curl -fsSL https://get.gortex.dev | sh', installable: false },
  pxpipe: { name: 'pxpipe', install: 'npm install -g pxpipe-proxy', installable: true },
};
const toolsWith = (...ids) => ({
  tools: Object.entries(CATALOG).map(([id, tool]) => ({ id, ...tool, ...(ids.includes(id) ? { installed: true, version: '1.0.1', path: `/usr/local/bin/${id}` } : { installed: false, version: '' }) })),
});
const context = (installed = [], patch = {}) => ({ level: 'full', tools: toolsWith(...installed), model: null, prefs: {}, ...patch });
const noRtk = context(), withRtk = context(['rtk']);

test('every pack is fully described and points at a known tool', () => {
  const ids = PACKS.map(pack => pack.id);
  assert.equal(new Set(ids).size, ids.length, 'pack ids are unique');
  for (const pack of PACKS) {
    assert.ok(pack.title && pack.summary && pack.saves && pack.source, pack.id);
    const share = typeof pack.share === 'function' ? pack.share('full') : pack.share;
    assert.ok(share > 0 && share < 1, `${pack.id} has a plausible share`);
    assert.ok(typeof pack.guidance === 'string' || typeof pack.guidance === 'function', pack.id);
    if (pack.needs) assert.ok(TOOL_IDS.includes(pack.needs), `${pack.id} needs a known tool`);
  }
});

test('a pack needing a tool is inert without it, and a saved switch can skip any pack', () => {
  assert.equal(packAvailable('caveman', noRtk), true, 'packs with no tool always work');
  assert.equal(packAvailable('rtk', noRtk), false, 'the tool must be installed');
  assert.equal(packAvailable('rtk', withRtk), true);
  assert.equal(packAvailable('gortex', noRtk), false, 'each tool gates its own pack');
  assert.equal(packAvailable('gortex', context(['gortex'])), true);
  assert.equal(packAvailable('rtk', context(['gortex'])), false, 'one tool does not stand in for another');
  assert.equal(packAvailable('pxpipe', context(['pxpipe'])), false, 'a model gate still applies');
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { model: { provider: 'claude', model: 'fable' } })), true);
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { workerModels: [{ provider: 'claude', model: 'fable' }] })), true, 'a worker model can clear the gate');
  memory.clear();
  assert.equal(packEnabled('caveman'), true, 'no switch, on by default');
  setPackEnabled('caveman', false);
  assert.equal(savedPrefs().caveman, false);
  assert.equal(packAvailable('caveman', { ...noRtk, prefs: savedPrefs() }), false, 'off skips it');
  setPackEnabled('caveman', true);
  assert.equal(packAvailable('caveman', { ...noRtk, prefs: savedPrefs() }), true);
});

test('guidance rides along when it changes and as a periodic reminder, never every message', () => {
  memory.clear();
  assert.equal(contextFor('t1', noRtk), '', 'nothing is sent while the saver is off');
  updateThread('t1', { packs: ['caveman'], level: 'full' });
  const first = contextFor('t1', noRtk);
  assert.match(first, /^\n\nResponse style \(PandaCode token saver/);
  assert.match(first, /Respond like smart caveman/);
  assert.match(first, /plain full sentences for security warnings/);
  for (let i = 1; i < REMIND_EVERY; i++) assert.equal(contextFor('t1', noRtk), '', `message ${i} stays quiet`);
  assert.notEqual(contextFor('t1', noRtk), '', 'then it is restated');
  updateThread('t1', { level: 'lite' });
  assert.match(contextFor('t1', noRtk), /Answer first\. No greeting/);
  updateThread('t1', { packs: [] });
  assert.match(contextFor('t1', noRtk), /: off\. Answer in your normal style again\./);
  assert.equal(contextFor('t1', noRtk), '', 'the switch-off is said once');
});

test('RTK guidance needs rtk installed, and packs combine in one block', () => {
  memory.clear();
  updateThread('t2', { packs: ['rtk'] });
  assert.equal(contextFor('t2', noRtk), '', 'without rtk the pack is inert');
  assert.match(contextFor('t2', withRtk), /Prefix shell commands with rtk/);
  updateThread('t2', { packs: ['lean-code', 'quiet-tools', 'rtk'] });
  const block = guidance(['lean-code', 'quiet-tools', 'rtk'], withRtk);
  assert.match(block, /least code that fully solves/);
  assert.match(block, /rg -n pattern path/);
  assert.doesNotMatch(block, /caveman/i);
});

test('threads start from the saved default and keep their own changes', () => {
  memory.clear();
  assert.deepEqual(threadSaver('fresh').packs, []);
  setDefaults({ packs: ['caveman', 'quiet-tools'], level: 'ultra' });
  assert.deepEqual(threadSaver('new-thread').packs, ['caveman', 'quiet-tools']);
  assert.equal(threadSaver('new-thread').level, 'ultra');
  updateThread('new-thread', { packs: ['lean-code'] });
  assert.deepEqual(threadSaver('new-thread').packs, ['lean-code']);
  assert.deepEqual(defaults().packs, ['caveman', 'quiet-tools']);
  setDefaults(null);
  assert.deepEqual(threadSaver('another').packs, []);
});

test('the estimate compounds, ignores unavailable tools, and stays plausible', () => {
  assert.equal(estimate([], noRtk), 0);
  assert.equal(estimate(['rtk'], noRtk), 0);
  const all = estimate(['caveman', 'lean-code', 'quiet-tools', 'rtk'], context(['rtk'], { level: 'ultra' }));
  assert.ok(all > 50 && all < 75, String(all));
  assert.ok(estimate(['caveman'], context([], { level: 'lite' })) < estimate(['caveman'], withRtk));
});

test('a nearly full context offers one-click tightening, only while something is left', () => {
  const full = { usedTokens: 820000, contextWindow: 1000000 };
  assert.equal(suggestion([], 'full', null), null, 'no reading, no hint');
  assert.equal(suggestion([], 'full', { usedTokens: 100000, contextWindow: 1000000 }), null, 'quiet below the threshold');
  assert.deepEqual(suggestion([], 'full', full), { addPacks: ['caveman', 'quiet-tools'], level: 'ultra' });
  assert.deepEqual(suggestion(['caveman'], 'full', full), { addPacks: ['quiet-tools'], level: 'ultra' });
  assert.deepEqual(suggestion(['caveman'], 'ultra', full), { addPacks: ['quiet-tools'] });
  assert.deepEqual(suggestion(['quiet-tools'], 'full', full), { addPacks: ['caveman'], level: 'ultra' });
  assert.equal(suggestion(['caveman', 'quiet-tools'], 'ultra', full), null, 'already tight');
  assert.equal(suggestion([], 'full', { usedTokens: 900000, contextWindow: 0 }), null, 'unknown window stays quiet');
  assert.deepEqual(suggestion(['rtk'], 'lite', { usedTokens: 750000, contextWindow: 1000000 }), { addPacks: ['caveman', 'quiet-tools'], level: 'ultra' }, 'exactly at the threshold counts as full');
});

test('the saver stamps when its configuration was sent, and reminders keep the stamp', () => {
  memory.clear();
  updateThread('t5', { packs: ['caveman'] });
  contextFor('t5', noRtk);
  const at = threadSaver('t5').changedAt;
  assert.equal(typeof at, 'number');
  for (let i = 0; i < REMIND_EVERY; i++) contextFor('t5', noRtk);
  assert.equal(threadSaver('t5').changedAt, at, 'reminders keep the original stamp');
  updateThread('t5', { packs: ['caveman', 'quiet-tools'] });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 60000;
    contextFor('t5', noRtk);
    assert.ok(threadSaver('t5').changedAt > at, 'a new configuration stamps again');
  } finally {
    Date.now = realNow;
  }
});

test('pxpipe guidance needs its tool and names the bare CLI, never its path', () => {
  memory.clear();
  updateThread('px', { packs: ['pxpipe'] });
  const supported = { model: { provider: 'claude', model: 'fable' } };
  assert.equal(contextFor('px', context([], supported)), '', 'without pxpipe the pack is inert');
  const on = context(['pxpipe'], supported);
  const block = guidance(['pxpipe'], on);
  assert.match(block, /pxpipe is installed/);
  assert.match(block, /run `pxpipe export <path>`/);
  assert.doesNotMatch(block, /\/usr\/local\/bin/, 'the detected path never reaches the agent');
  assert.match(block, /Read factsheet\.txt first/);
  assert.match(block, /fall back to reading the file/);
  assert.ok(estimate(['pxpipe'], context([], supported)) === 0, 'unavailable pxpipe saves nothing');
  assert.ok(estimate(['pxpipe'], on) > 0, 'installed pxpipe counts');
});

test('pxpipe is skipped on models that cannot read its pages, and its switch turns it off', () => {
  memory.clear();
  assert.equal(readsImagePages('claude', 'fable'), true);
  assert.equal(readsImagePages('antigravity', 'gemini-4-hydrogen'), true);
  assert.equal(readsImagePages('antigravity', 'gemini-3.8-flash'), true);
  assert.equal(readsImagePages('claude', 'opus'), false, 'a strong reader, not a dense-page reader');
  assert.equal(readsImagePages('antigravity', 'claude-sonnet-4-6'), false);
  assert.equal(readsImagePages('grok', 'grok-4.6'), false, 'no image input');
  assert.equal(readsImagePages('zcode', 'glm-5.3'), false, 'no image input');
  assert.equal(packAvailable('pxpipe', context(['pxpipe'])), false, 'no model, no images');
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { model: { provider: 'claude', model: 'opus' } })), false);
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { model: { provider: 'claude', model: 'opus' }, workerModels: [{ provider: 'claude', model: 'fable' }] })), true, 'a supported worker model clears it despite an unsupported thread model');
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { workerModels: [{ provider: 'claude', model: 'fable' }] })), true, 'no thread model, workers alone count');
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { workerModels: [{ provider: 'claude', model: 'opus' }] })), false, 'unsupported workers keep it closed');
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { workerModels: [] })), false, 'no workers either, still closed');
  assert.equal(packEnabled('pxpipe'), true, 'on by default');
  setPackEnabled('pxpipe', false);
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { model: { provider: 'claude', model: 'fable' }, prefs: savedPrefs() })), false, 'the switch skips even a supported model');
  setPackEnabled('pxpipe', true);
  assert.equal(packAvailable('pxpipe', context(['pxpipe'], { model: { provider: 'claude', model: 'fable' }, prefs: savedPrefs() })), true);
});

test('pxpipe changes prompt guidance when only workers can read its pages', () => {
  const supported = { provider: 'claude', model: 'fable' };
  const unsupported = { provider: 'claude', model: 'opus' };
  const mixed = context(['pxpipe'], { model: unsupported, workerModels: [unsupported, supported] });
  updateThread('mixed-pxpipe', { packs: ['pxpipe'] });
  const delegated = contextFor('mixed-pxpipe', mixed);
  assert.match(delegated, /only workers with supported models/i);
  assert.doesNotMatch(delegated, /Before reading a large file.*run/);
  assert.equal(contextFor('mixed-pxpipe', mixed), '');
  const direct = contextFor('mixed-pxpipe', { ...mixed, model: supported });
  assert.match(direct, /Before reading a large file.*run/);
  assert.match(contextFor('mixed-pxpipe', mixed), /only workers with supported models/i);
  assert.match(contextFor('mixed-pxpipe', { ...mixed, workerModels: [unsupported] }), /: off\./);
});

const totals = (replies, output, input = 0, cacheWrite = 0, cacheRead = 0) => ({ replies, input, cacheRead, cacheWrite, output });

test('a hook that already runs commands through rtk keeps its guidance and its estimate out', () => {
  memory.clear();
  const claude = { model: { provider: 'claude', model: 'opus' } };
  const hooked = context(['rtk'], claude);
  hooked.tools.tools.find(tool => tool.id === 'rtk').hooked = ['claude'];
  assert.equal(hookRunsRtk(hooked), true);
  updateThread('hooked', { packs: ['rtk', 'quiet-tools'] });
  const block = contextFor('hooked', hooked);
  assert.match(block, /rg -n pattern path/);
  assert.doesNotMatch(block, /Prefix shell commands with rtk/);
  assert.equal(estimate(['rtk'], hooked), 0, 'nothing is saved twice');
  assert.equal(packAvailable('rtk', { ...hooked, model: { provider: 'codex', model: 'gpt' } }), true, 'the hook belongs to one harness');
  assert.equal(packAvailable('rtk', context(['rtk'], claude)), true, 'installed without a hook still needs the guidance');
});

test('usage is split where the packs changed, and compared per reply', () => {
  memory.clear();
  updateThread('m', { packs: ['quiet-tools'] });
  contextFor('m', noRtk);
  noteUsage('m', threadSaver('m').changedAt, null);
  assert.equal(threadSaver('m').before.replies, 0, 'a new thread has nothing before');
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 60000;
    updateThread('m', { packs: ['quiet-tools', 'caveman'] });
    contextFor('m', noRtk);
  } finally { Date.now = realNow; }
  const at = threadSaver('m').changedAt;
  noteUsage('m', at - 1, totals(5, 5));
  assert.equal(threadSaver('m').base, undefined, 'a reading for an older change is dropped');
  noteUsage('m', at, totals(100, 21200, 25800, 100000, 9e6));
  const saver = threadSaver('m');
  const now = usedSince(totals(150, 31000, 33200, 150000, 12e6), saver.base);
  assert.deepEqual(now, totals(50, 9800, 7400, 50000, 3e6));
  assert.deepEqual(comparison(saver.before, now), { before: { replies: 100, output: 212, fresh: 1258 }, now: { replies: 50, output: 196, fresh: 1148 }, outputChange: -8 });
});

test('a configuration without its own reading is never compared, nor is the one after it', () => {
  memory.clear();
  const realNow = Date.now;
  let at = 1000;
  try {
    Date.now = () => at;
    const change = packs => { at += 1000; updateThread('r', { packs }); contextFor('r', noRtk); return threadSaver('r'); };
    change(['caveman']);
    noteUsage('r', at, totals(20, 4000));
    assert.equal(threadSaver('r').before.replies, 20);
    const pending = change(['quiet-tools']);
    assert.equal(pending.base, undefined, 'the old reading does not stand in for the pending one');
    assert.equal(pending.before, undefined);
    change(['lean-code']);
    noteUsage('r', at, totals(90, 9000));
    assert.equal(threadSaver('r').base.replies, 90);
    assert.equal(threadSaver('r').before, undefined, 'two windows are not merged into one');
    change([]);
    noteUsage('r', at, totals(120, 12000));
    assert.equal(threadSaver('r').before.replies, 30, 'and measuring recovers at the next change');
  } finally { Date.now = realNow; }
});

test('no comparison without enough replies on both sides or once a log is gone', () => {
  const enough = totals(COMPARE_MIN_REPLIES, 1000), few = totals(COMPARE_MIN_REPLIES - 1, 1000);
  assert.equal(comparison(enough, few), null);
  assert.equal(comparison(few, enough), null);
  assert.equal(comparison(undefined, enough), null);
  assert.equal(comparison(enough, null), null);
  assert.equal(comparison(enough, totals(COMPARE_MIN_REPLIES, 1200)).outputChange, 20, 'a rise is reported as a rise');
  assert.equal(usedSince(totals(5, 10), totals(9, 100)), null);
  assert.deepEqual(usedSince(totals(0, 500), totals(12, 100)), totals(0, 400), 'moving to a harness without a reply count keeps the totals and stops comparing');
});
