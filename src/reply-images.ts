import { escape, icon } from './dom.ts';
import { fileReference, findFileReferences } from './file-links.ts';
import { basename } from './tool-text.ts';

/* Images an agent's saved reply cites by path (a `Prova:` line naming `C:/…/shot.png`): a row of previews under the
 * block that names them, which the transcript's `attachToolImages` loads and opens in the image viewer. `tool_image`
 * serves a path only when one of the task's saved agent replies names it (tool_images_auth.rs). */

/** The image types `tool_image` serves. */
const IMAGE = /\.(?:png|jpe?g|gif|webp)$/i;
const BLOCK = 'p,li,td,th,h1,h2,h3,h4,h5,h6,dd,dt,blockquote';
const MAX_IMAGES = 24;

/** Image paths with a folder (`shots/a.png`, `C:/proof/a.png`) named in `text`, in order. */
export function imagePathsIn(text: string, whole = false): string[] {
  const found = whole ? [fileReference(text.trim())].filter((path): path is string => Boolean(path)) : findFileReferences(text).map(ref => ref.path);
  return found.filter(path => IMAGE.test(path) && /[\\/]/.test(path));
}

export function replyImageHtml(path: string): string {
  return `<button type="button" class="tool-image-thumb tool-image-card-button reply-image" data-tool-image="${escape(path)}" aria-label="Open image ${escape(basename(path))}" title="${escape(path)}">`
    + `${icon('images', 'tool-image-placeholder')}<img alt="" decoding="async" hidden></button>`;
}

/** Append a preview row to each block of `root` that names image paths (each path once, the first block naming it).
 *  Code blocks are left alone. Run on freshly written HTML; earlier rows are replaced. */
export function decorateReplyImages(root: HTMLElement): void {
  root.querySelectorAll('.reply-images').forEach(row => row.remove());
  const seen = new Set<string>(), blocks = new Map<Element, string[]>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node && seen.size < MAX_IMAGES; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest('pre')) continue;
    for (const path of imagePathsIn((node as Text).data, parent.tagName === 'CODE')) {
      if (seen.has(path) || seen.size >= MAX_IMAGES) continue;
      seen.add(path);
      const block = parent.closest(BLOCK) ?? parent;
      blocks.set(block, [...blocks.get(block) ?? [], path]);
    }
  }
  for (const [block, paths] of blocks) {
    const row = document.createElement('span');
    row.className = 'reply-images';
    row.innerHTML = paths.map(replyImageHtml).join('');
    block.append(row);
  }
}
