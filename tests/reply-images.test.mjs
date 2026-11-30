import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.document ??= { documentElement: { dataset: {} } };
const { imagePathsIn, replyImageHtml } = await import('../src/reply-images.ts');

test('image paths with a folder are found in reply text', () => {
  assert.deepEqual(imagePathsIn('Prova: C:/Users/me/.provas/game/feats/inbox/png/4-badge-auxiliary.png'), ['C:/Users/me/.provas/game/feats/inbox/png/4-badge-auxiliary.png']);
  assert.deepEqual(imagePathsIn('see shots/a.png and /tmp/b.JPG, then docs/c.webp.'), ['shots/a.png', '/tmp/b.JPG', 'docs/c.webp']);
  assert.deepEqual(imagePathsIn('C:/proof/a.png', true), ['C:/proof/a.png']);
});

test('bare names, other types and web addresses are not previewed', () => {
  assert.deepEqual(imagePathsIn('the logo.png file'), []);
  assert.deepEqual(imagePathsIn('docs/diagram.svg and report/index.html'), []);
  assert.deepEqual(imagePathsIn('https://example.com/a/b.png'), []);
});

test('preview markup escapes hostile paths', () => {
  const html = replyImageHtml('shots/"><img src=x onerror=alert(1)>.png');
  assert.ok(!html.includes('"><img'), html);
  assert.equal((html.match(/<img /g) ?? []).length, 1, 'only the placeholder img');
  assert.match(html, /^<button type="button" class="tool-image-thumb tool-image-card-button reply-image" data-tool-image="shots\/&quot;&gt;&lt;img/);
});
