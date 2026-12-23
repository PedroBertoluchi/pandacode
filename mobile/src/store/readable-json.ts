// The desktop's readableLines (src/readable-json.ts), kept in step with it.
/** Labels, tones and markup a reader gains nothing from: skipped with their value. */
const HIDDEN = new Set(['type', 'tone', 'trend', 'align', 'kind', 'html', 'css', 'prompt', 'chart', 'key']);
const TOKEN = /"((?:\\[^]|[^"\\])*)(?:"(\s*:)?|\\?$)|[{}[\]]|-?\d+(?:\.\d+)?|true|false/g;
const MAX_SCAN = 20_000;
const MAX_LINES = 80;
const MAX_LINE = 400;

function unescaped(text: string): string {
  try { return JSON.parse(`"${text}"`) as string; } catch { return text; }
}

/** The words inside a view's JSON, valid or not: one line per object or list, its values joined by ` · `.
 *  Empty when the source is not JSON or holds no text. */
export function readableLines(source: string): string[] {
  if (!/^\s*[{[]/.test(source)) return [];
  const lines: string[] = [];
  let line: string[] = [];
  let key = '';
  const flush = () => { if (line.length) lines.push(line.join(' · ').slice(0, MAX_LINE)); line = []; key = ''; };
  for (const match of source.slice(0, MAX_SCAN).matchAll(TOKEN)) {
    if (lines.length >= MAX_LINES) break;
    if (/^[{}[\]]$/.test(match[0])) { const list = match[0] === '['; const kept = key; if (!list || line.length) flush(); if (list) key = kept; continue; }
    if (match[2]) { key = unescaped(match[1]); continue; }
    if (!HIDDEN.has(key)) {
      const value = match[1] === undefined ? match[0] : unescaped(match[1]).trim();
      if (value === 'true') line.push(key);
      else if (value && value !== 'false') line.push(value);
    }
    key = '';
  }
  flush();
  return lines;
}
