import { decodeToolActivity } from './tool-activity.ts';
import { summarizeTools } from './tool-trace-summary.ts';
import { escape, markdownHtml, morph } from './dom.ts';
import { formatDuration } from './turn-activity.ts';
import type { Message, MessagePage, ToolActivity } from './types.ts';

type Row = Pick<Message, 'id' | 'role' | 'content' | 'createdAt'>;
export type Step = { key: string; at: number; text: string; tools: ToolActivity[] };
export type LiveText = { text: string; at: number };

const MAX_PAGES = 30;
const REFRESH_MS = 3000;
const RETRY_MS = 10_000;
const TEXT_LIMIT = 300;
const isTurnStart = (row: Row): boolean => row.role === 'user' || row.role === 'coordination';
const lastTurnStart = (rows: readonly Row[]): number => rows.map(isTurnStart).lastIndexOf(true);

export function shortText(text: string): string {
  const prose = text.split(/^ {0,3}(?:```|~~~)/m)[0].trim();
  if (prose === text && text.length <= TEXT_LIMIT) return text;
  const kept: string[] = [];
  for (const paragraph of prose.split(/\n{2,}/)) {
    if (kept.length && kept.join('').length + paragraph.length > TEXT_LIMIT) break;
    kept.push(paragraph);
  }
  const head = kept.join('\n\n');
  return (head.length > TEXT_LIMIT * 2 ? head.slice(0, TEXT_LIMIT * 2).replace(/\s+\S*$/, '') : head) + ' …';
}

export function turnSteps(rows: readonly Row[], live?: LiveText): Step[] {
  const start = lastTurnStart(rows);
  if (start < 0 && !rows.length && !live?.text.trim()) return [];
  const first = rows[Math.max(start, 0)];
  const opening: Step = { key: 'start', at: first?.createdAt ?? live?.at ?? 0, text: '', tools: [] };
  const steps = [opening];
  for (const row of rows.slice(start + 1)) {
    if (row.role === 'assistant' && row.content.trim()) steps.push({ key: String(row.id), at: row.createdAt, text: row.content.trim(), tools: [] });
    else if (row.role === 'tool') {
      const tool = decodeToolActivity(row.content);
      if (tool) steps.at(-1)!.tools.push(tool);
    }
  }
  const text = live?.text.trim();
  if (text && text !== steps.filter(step => step.text).pop()?.text) steps.push({ key: 'live', at: live!.at, text, tools: [] });
  return opening.tools.length || steps.length === 1 ? steps : steps.slice(1);
}

export async function stepsHtml(steps: readonly Step[], running: boolean, now: number, format: (text: string) => Promise<string> = markdownHtml): Promise<string> {
  const items = await Promise.all(steps.map(async (step, index) => {
    const next = steps[index + 1], active = running && !next;
    const work = step.tools.length ? summarizeTools(step.tools, { live: active }) : '';
    const spent = next ? formatDuration(next.at - step.at) : active ? formatDuration(now - step.at) : '';
    const time = new Date(step.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `<li data-id="${escape(step.key)}"${active ? ' data-active aria-current="step"' : ''}><time datetime="${new Date(step.at).toISOString()}">${time}</time><div>`
      + `<div class="turn-step-text">${step.text ? await format(shortText(step.text)) : '<p>Started</p>'}</div>`
      + `<small>${work ? `<span>${escape(work)}</span>` : ''}${spent ? `<span${active ? ` data-step-since="${step.at}"` : ''}>${spent}</span>` : ''}</small></div></li>`;
  }));
  return items.reverse().join('');
}

export function createTurnSteps(host: {
  page(sessionId: string, beforeId?: number): Promise<MessagePage>;
  live(sessionId: string): LiveText | undefined;
  running(sessionId: string): boolean;
  target(): { element: HTMLElement; sessionId: string } | undefined;
}) {
  let sessionId = '', rows: Row[] = [], failed = false, loaded = false, reading = false, again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function read(id: string): Promise<Row[]> {
    const known = rows.at(-1)?.id;
    let page = await host.page(id), fresh: Row[] = page.messages;
    for (let pages = 1; pages < MAX_PAGES && page.hasOlder && fresh.length && !(known && fresh[0].id <= known) && !fresh.some(isTurnStart); pages++) {
      page = await host.page(id, fresh[0].id);
      if (!page.messages.length) break;
      fresh = [...page.messages, ...fresh];
    }
    const from = fresh[0]?.id ?? Infinity;
    const all = [...rows.filter(row => row.id < from), ...fresh];
    return all.slice(Math.max(lastTurnStart(all), 0));
  }

  async function draw(id: string): Promise<void> {
    const running = host.running(id), html = await stepsHtml(turnSteps(rows, running ? host.live(id) : undefined), running, Date.now());
    const target = host.target();
    if (!target || target.sessionId !== id || sessionId !== id) return;
    const empty = failed ? 'Could not load the steps. Trying again shortly.' : loaded ? 'No steps yet.' : 'Loading steps…';
    morph(target.element, `<h3>Steps</h3>${html ? `<ol>${html}</ol>` : `<p class="turn-steps-empty"${failed ? ' role="alert"' : ''}>${empty}</p>`}`, 7);
  }

  async function refresh(): Promise<void> {
    clearTimeout(timer); timer = undefined;
    const id = host.target()?.sessionId;
    if (!id) return;
    if (id !== sessionId) { sessionId = id; rows = []; loaded = failed = false; void draw(id); }
    if (reading) { again = true; return; }
    reading = true;
    try {
      const next = await read(id);
      if (sessionId === id) { rows = next; loaded = true; failed = false; }
    } catch (error) {
      console.error('turn steps', error);
      if (sessionId === id) failed = true;
    } finally { reading = false; }
    await draw(id);
    if (failed && !timer) timer = setTimeout(() => void refresh(), RETRY_MS);
    if (again) { again = false; void refresh(); }
  }

  return {
    shown(id: string): void { if (id !== sessionId) void refresh(); },
    reopened(): void { void refresh(); },
    changed(id: string): void { if (!timer && host.target()?.sessionId === id) timer = setTimeout(() => void refresh(), REFRESH_MS); },
    tick(now: number): void {
      const clock = host.target()?.element.querySelector<HTMLElement>('[data-step-since]');
      if (!clock) return;
      const text = formatDuration(now - Number(clock.dataset.stepSince));
      if (clock.textContent !== text) clock.textContent = text;
    },
  };
}
