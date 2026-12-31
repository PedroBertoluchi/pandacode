import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const read = (path: string) => readFileSync(new URL(`../website/src/${path}`, import.meta.url), 'utf8');

test('the site header keeps its links clear of the logo and the download button', async ({ page }) => {
  const nav = read('pages/index.astro').match(/<nav class="nav-inner"[\s\S]*?<\/nav>/)?.[0] ?? '';
  const header = nav
    .replace('<PreviewTag />', () => read('components/PreviewTag.astro'))
    .replace('/favicon.svg', "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>");
  await page.setContent(`<style>${read('style.css')}</style><header class="navigation">${header}</header>`);
  await expect(page.locator('.release-tag')).toBeVisible();
  for (const width of [761, 768, 820, 899, 900, 960, 961, 1024, 1100, 1180, 1181, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    const gaps = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const links = box('.nav-links');
      return { logo: links.left - box('.release-tag').right, download: box('.nav-inner .button').left - links.right };
    });
    expect(gaps.logo, `logo at ${width}px`).toBeGreaterThan(0);
    expect(gaps.download, `download at ${width}px`).toBeGreaterThan(0);
  }
});
