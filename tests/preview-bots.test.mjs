import assert from 'node:assert/strict';
import test from 'node:test';
import { invokeBots } from '../src/preview-bots.ts';

const host = { invoke: async () => null, emit() {}, addProject: name => ({ id: 'project-' + name, name }) };
const call = (command, args) => invokeBots(command, args, host);

test('forgetting a memory also takes its text out of the bot activity', async () => {
  const bot = await call('bot_create', { input: { name: 'Leo', mode: 'ask', provider: 'claude' } });
  const secret = await call('bot_remember', { botId: bot.id, content: 'The staging door code is 4417' });
  await call('bot_remember', { botId: bot.id, content: 'Prefers short answers' });
  await call('bot_forget', { botId: bot.id, memoryId: secret.id });
  const summaries = (await call('bot_activity', { botId: bot.id })).map(item => item.summary);
  assert.ok(!summaries.some(text => text.includes('4417')));
  assert.ok(summaries.includes('Remembered something'));
  assert.ok(summaries.includes('Remembered: Prefers short answers'));
  await assert.rejects(call('bot_forget', { botId: bot.id, memoryId: secret.id }), /already removed/);
});
