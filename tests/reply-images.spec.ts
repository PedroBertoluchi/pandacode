import { expect, test } from '@playwright/test';

test.describe.configure({ timeout: 60_000 });

// A saved reply that cites image paths shows previews under the line; a preview opens the viewer, which zooms with
// the wheel (sharp pixels past actual size), pans by dragging, and fits again on a click.
const FIXTURE = 'tests/fixtures/sample.png';
const ABSOLUTE = '/Users/you/.provas/game/feats/inbox/png/4-badge-auxiliary.png';

test('a reply citing image paths previews them and opens a zoomable viewer', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/?trace');
  await page.evaluate(async ({ fixture, absolute }) => {
    const traces = await import('/src/preview-traces.ts' as string);
    const sessionId = traces.GALLERY_ID as string, at = Date.now() - 20_000;
    traces.galleryMessages.push(
      { id: 9299, sessionId, role: 'user', content: 'Show me the proof.', createdAt: at - 1000 },
      { id: 9300, sessionId, role: 'assistant', createdAt: at,
        content: `Done.\n\nProva: \`${absolute}\`\n\n- Pixel art: ${fixture}\n\n\`\`\`\nffmpeg -i in.mp4 out/frame.png\n\`\`\`` },
    );
  }, { fixture: FIXTURE, absolute: ABSOLUTE });
  await page.locator('.task-item', { hasText: 'Tool gallery' }).click();
  const reply = page.locator('[data-markdown="9300"]');
  const previews = reply.locator('.reply-images .reply-image');
  // One per cited path, none for the code block.
  await expect(previews).toHaveCount(2);
  // Previews load as they near the reader: unfold the reply so the second one shows.
  const more = page.locator('.turn-card').last().getByRole('button', { name: 'Read more' });
  if (await more.isVisible()) await more.click();
  await expect(previews.nth(0)).toHaveAttribute('data-tool-image', ABSOLUTE);
  await expect(previews.nth(1)).toHaveAttribute('data-tool-image', FIXTURE);
  await expect(previews.nth(1).locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
  await expect(previews.nth(0).locator('img')).toHaveAttribute('src', /^data:image\//);

  await previews.nth(1).click();
  const viewer = page.locator('dialog.tool-image-viewer');
  const image = viewer.locator('.tool-image-viewer-image');
  await expect(viewer.locator('.tool-image-viewer-name')).toHaveText('sample.png');
  await expect(image).toHaveAttribute('src', /^data:image\/png/);
  const natural = await image.evaluate(node => (node as HTMLImageElement).naturalWidth);
  // The wheel zooms in around the pointer; a tiny image ends up magnified with sharp pixels.
  const box = (await image.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1500);
  await expect(viewer).toHaveClass(/is-actual/);
  await expect(viewer).toHaveClass(/is-pixelated/);
  expect(await image.evaluate(node => (node as HTMLImageElement).getBoundingClientRect().width)).toBeGreaterThan(natural * 2);
  expect(await image.evaluate(node => getComputedStyle(node).imageRendering)).toBe('pixelated');
  // Zooming far enough out fits the image again.
  await page.mouse.wheel(0, 3000);
  await expect(viewer).not.toHaveClass(/is-actual/);
  expect(errors).toEqual([]);
});

test('a zoomed image pans by dragging and a click fits it again', async ({ page }) => {
  await page.goto('/?trace');
  await page.evaluate(async ({ absolute }) => {
    const traces = await import('/src/preview-traces.ts' as string);
    const sessionId = traces.GALLERY_ID as string;
    traces.galleryMessages.push({ id: 9301, sessionId, role: 'assistant', content: `Prova: ${absolute}`, createdAt: Date.now() - 1000 });
  }, { absolute: ABSOLUTE });
  await page.locator('.task-item', { hasText: 'Tool gallery' }).click();
  await page.locator('[data-markdown="9301"] .reply-image').click();
  const viewer = page.locator('dialog.tool-image-viewer');
  const image = viewer.locator('.tool-image-viewer-image');
  const stage = viewer.locator('.tool-image-viewer-stage');
  await expect(image).toHaveAttribute('src', /^data:image\//);
  const box = (await image.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1500);
  await expect(viewer).toHaveClass(/is-actual/);
  const before = await stage.evaluate(node => [node.scrollLeft, node.scrollTop]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2 - 80, { steps: 6 });
  await page.mouse.up();
  const after = await stage.evaluate(node => [node.scrollLeft, node.scrollTop]);
  expect(after[0]).toBeGreaterThan(before[0]);
  expect(after[1]).toBeGreaterThan(before[1]);
  // The drag's own click does not fit the image; a plain click does.
  await expect(viewer).toHaveClass(/is-actual/);
  const view = (await stage.boundingBox())!;
  await page.mouse.click(view.x + view.width / 2, view.y + view.height / 2);
  await expect(viewer).not.toHaveClass(/is-actual/);
});
