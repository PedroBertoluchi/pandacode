import { expect, test } from '@playwright/test';

/* A reply the reader opened with Read more stays open when a page that cuts its turn elsewhere renames the turn. */
test('an opened reply stays open after its turn key changes', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.locator('#prompt')).toBeVisible({ timeout: 30_000 });
  const keys = await page.evaluate(async () => {
    const { replyHtml, watchReplies } = await import('/src/turn-card.ts');
    const { groupTurns } = await import('/src/turn-activity.ts');
    const message = (id: number, role: string, content: string) => ({ id, sessionId: 's', role, content, createdAt: id });
    const tool = (id: number) => message(id, 'tool', JSON.stringify({ type: 'tool_activity', version: 1, id: `t${id}`, name: 'Read', status: 'completed', input: 'a', output: 'b' }));
    const turn = [tool(1), tool(2), message(42, 'assistant', 'done')] as Parameters<typeof groupTurns>[0];
    const cut = groupTurns(turn.slice(1))[0].key, whole = groupTurns(turn)[0].key;
    const host = document.createElement('section');
    host.id = 'open-test';
    host.style.cssText = 'position:fixed;top:40px;left:40px;width:480px;z-index:999';
    (window as Window & { __redraw?: () => void }).__redraw = () => { host.innerHTML = replyHtml('<p>More context.</p>'.repeat(30), whole, '', false, '42'); };
    host.innerHTML = replyHtml('<p>More context.</p>'.repeat(30), cut, '', false, '42');
    document.body.append(host);
    watchReplies(host);
    return [cut, whole];
  });
  expect(keys[0]).not.toBe(keys[1]);
  await page.locator('#open-test').getByRole('button', { name: 'Read more' }).click();
  await page.evaluate(() => (window as Window & { __redraw?: () => void }).__redraw!());
  await expect(page.locator('#open-test .turn-card-reply')).toHaveAttribute('data-open', '');
});
