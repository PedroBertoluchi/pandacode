import { expect, test } from '@playwright/test';

test('an inert code block cannot scroll inside a collapsed reply', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.task-item.selected')).toHaveCount(1);
  const overflow = await page.evaluate(async () => {
    await import('/src/turn-card.css' as string);
    const reply = Object.assign(document.createElement('div'), { className: 'turn-card-reply' });
    reply.setAttribute('data-overflow', '');
    reply.innerHTML = '<div class="turn-card-reply-body"><pre data-reply-inert style="width:80px"><code>a long line of code that does not fit</code></pre></div>';
    document.body.append(reply);
    const read = () => getComputedStyle(reply.querySelector('pre')!).overflowX;
    const collapsed = read();
    reply.setAttribute('data-open', '');
    const open = read();
    reply.remove();
    return { collapsed, open };
  });
  expect(overflow.collapsed).toBe('clip');
  expect(overflow.open).not.toBe('clip');
});
