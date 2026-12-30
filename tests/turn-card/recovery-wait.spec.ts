import { expect, test } from '@playwright/test';

test('a failed turn waiting to resume keeps Stop and Esc, which cancel it', async ({ page }) => {
  await page.route('**/src/preview.ts*', async route => {
    const response = await route.fetch(), source = await response.text();
    const marker = /switch\s*\(command\)\s*\{/;
    expect(source).toMatch(marker);
    const body = source.replace(marker, `
      if (command === 'stop_session') (window.__stopCalls ??= []).push(args.sessionId);
      switch (command) {`);
    await route.fulfill({ response, body: body + `
      window.__agent = event => emit('agent-event', event);
      window.__recoveryWaiting = event => emit('recovery-waiting', event);
    ` });
  });
  await page.goto('/');
  await expect(page.locator('#prompt')).toBeEnabled({ timeout: 60_000 });
  const openId = () => page.evaluate(() => (window as any).__previewHints.visible as string | null);
  await expect.poll(openId).toBeTruthy();
  const id = (await openId())!;
  const agent = (event: Record<string, unknown>) => page.evaluate(value => (window as any).__agent(value), { sessionId: id, ...event });
  const stop = page.locator('#composer [data-action="stop"]');
  await agent({ kind: 'status', text: 'Working…' });
  await expect(stop).toBeVisible();
  await agent({ kind: 'done', data: { outcome: 'failed', recovering: 30_000 } });
  await expect(stop).toBeVisible();
  await page.locator('#prompt').focus();
  await page.keyboard.press('Escape');
  await expect(stop).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__stopCalls)).toEqual([id]);
  await page.evaluate(value => (window as any).__recoveryWaiting(value), { sessionId: id, recovering: 86_400_000 });
  await expect(stop).toBeVisible();
  await page.locator('#prompt').focus();
  await page.keyboard.press('Escape');
  await expect(stop).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__stopCalls)).toEqual([id, id]);
});
