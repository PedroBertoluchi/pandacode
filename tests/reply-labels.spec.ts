import { expect, test } from '@playwright/test';

test.describe.configure({ timeout: 60_000 });

// A saved reply's labelled blocks (Andamento, Falta, Prova…) are marked for their highlight, and the Prova block
// gets an Open report button for the report it cites.
const REPORT = 'C:/Users/you/.provas/app/feats/x/relatorio.html';

test('reply labels are highlighted and the proof block opens its report', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?trace');
  await page.evaluate(async report => {
    const traces = await import('/src/preview-traces.ts' as string);
    const sessionId = traces.GALLERY_ID as string, at = Date.now() - 20_000;
    traces.galleryMessages.push(
      { id: 9399, sessionId, role: 'user', content: 'Status?', createdAt: at - 1000 },
      { id: 9400, sessionId, role: 'assistant', createdAt: at,
        content: `Andamento: 80% (4 de 5 etapas).\n\nResultado: deu certo.\n\nFalta: publicar (ninguém, parado): o build leva 10 min.\n\nProva: \`${report}\`\nStack: TypeScript.\n\nO que Falta: nada aqui.` },
    );
    (window as unknown as { __opened: string[] }).__opened = [];
  }, REPORT);
  await page.locator('.task-item', { hasText: 'Tool gallery' }).click();
  const reply = page.locator('[data-markdown="9400"]');
  const more = page.locator('.turn-card').last().getByRole('button', { name: 'Read more' });
  if (await more.isVisible()) await more.click();
  await expect(reply.locator('p[data-reply-label]')).toHaveCount(4);
  await expect(reply.locator('p[data-reply-label="falta"]')).toContainText('publicar');
  await expect(reply.locator('p', { hasText: 'O que Falta' })).not.toHaveAttribute('data-reply-label', /./);
  const falta = await reply.locator('p[data-reply-label="falta"]').evaluate(node => getComputedStyle(node).borderLeftWidth);
  expect(falta).toBe('3px');
  const open = reply.locator('p[data-reply-label="prova"] .reply-report');
  await expect(open).toHaveCount(1);
  await expect(open).toHaveText('Open report');
  await expect(open).toHaveAttribute('data-report-path', REPORT);
  await open.click();
  await page.waitForTimeout(200);
  if (process.env.REPLY_LABELS_SHOT) await reply.screenshot({ path: process.env.REPLY_LABELS_SHOT });
  expect(errors).toEqual([]);
});
