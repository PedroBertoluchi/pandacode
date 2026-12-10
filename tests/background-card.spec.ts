import { expect, test } from '@playwright/test';

test('a card that ran in the background reopens without a stale "Generating response" or a loading skeleton', async ({ page }) => {
  await page.route('**/src/main.ts*', async route => {
    const response = await route.fetch();
    const source = await response.text();
    const marker = /const hiddenStream = !preview &&/;
    expect(source).toMatch(marker);
    await route.fulfill({ response, body: source.replace(marker, 'const hiddenStream = true &&') });
  });
  await page.route('**/src/preview.ts*', async route => {
    const response = await route.fetch();
    const source = await response.text();
    const marker = /switch \(command\) \{/;
    expect(source).toMatch(marker);
    await route.fulfill({ response, body: source.replace(marker, `
      if (command === 'send_message') {
        const s = session(args.sessionId);
        s.status = 'running'; s.taskStage = 'in_progress'; s.updatedAt = Date.now();
        messages[s.id] ??= [];
        messages[s.id].push({ id: ++id, sessionId: s.id, role: 'user', content: args.text, createdAt: Date.now() });
        let pending = '';
        window.__background = {
          id: s.id,
          text(text) { pending += text; agent({ sessionId: s.id, kind: 'text', text }); },
          messageStart() {
            if (pending) messages[s.id].push({ id: ++id, sessionId: s.id, role: 'assistant', content: pending, createdAt: Date.now() });
            pending = '';
            agent({ sessionId: s.id, kind: 'message_start', text: '' });
          },
          think(text) { agent({ sessionId: s.id, kind: 'thinking', text }); },
        };
        agent({ sessionId: s.id, kind: 'status', text: 'Starting agent' });
        return undefined;
      }
      switch (command) {`) });
  });
  await page.goto('/');
  await expect(page.locator('.task-item.selected .task-title')).toHaveText('Make search feel instant');
  await page.getByRole('button', { name: /^New task (⌘|Ctrl) N$/ }).click();
  const prompt = page.getByRole('textbox', { name: 'Message your coding agent', exact: true });
  await expect(prompt).toBeEnabled();
  await prompt.fill('Run while I look elsewhere');
  await prompt.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__background?.id ?? '')).not.toBe('');
  const id: string = await page.evaluate(() => (window as any).__background.id);
  await expect(page.locator('#stream-region .turn-card.is-live')).toHaveCount(1);

  await page.locator('.task-item', { hasText: 'Make search feel instant' }).click();
  await expect(page.locator('.task-item.selected .task-title')).toHaveText('Make search feel instant');
  await page.evaluate(() => {
    const run = (window as any).__background;
    run.text('Said while the thread was hidden.');
    run.messageStart();
    run.think('Planning the next step.');
  });

  await page.locator(`.task-item[data-id="${id}"]`).click();
  const card = page.locator('#stream-region .turn-card.is-live');
  await expect(card).toHaveCount(1);
  await expect(card.locator('.activity-limit')).toHaveText('Earlier activity will be available in saved history.');
  await expect(card.locator('.turn-activity-label')).toContainText('Thinking');
  await expect(card.locator('.turn-activity-label')).not.toContainText('Generating response');
  await expect(card.locator('.turn-card-skeleton')).toBeHidden();
});
