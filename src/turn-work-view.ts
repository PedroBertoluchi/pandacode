import { escape } from './dom.ts';
import { plainLine, type Work, type WorkState } from './turn-work.ts';

const SETTLED: Partial<Record<WorkState, string>> = { approved: 'Approved', failed: 'Failed', stopped: 'Stopped', early: 'Stopped before finishing' };
const QUIET_MS = 10 * 60_000;
const RECENT_DONE = 3;
type Tone = 'waiting' | 'live' | 'quiet' | 'stopped' | 'fixes' | 'done';
export type WorkView = { request: string; latest?: { text: string; at: number }; sessionId: string; now: number; running: boolean; ending?: string; needsYou: number; allOpen: boolean };

const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export function minutes(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 60_000));
  return total < 1 ? '<1m' : total < 60 ? `${total}m` : `${Math.floor(total / 60)}h ${total % 60}m`;
}
function toneOf(work: Work, now: number): Tone {
  if (work.state === 'waiting') return 'waiting';
  if (work.state === 'running') return now - work.updatedAt >= QUIET_MS ? 'quiet' : 'live';
  if (work.state === 'failed' || work.state === 'early' || work.state === 'stopped') return 'stopped';
  return work.state === 'rejected' ? 'fixes' : 'done';
}

function rowHtml(work: Work, tone: Tone, view: WorkView): string {
  const active = tone === 'waiting' || tone === 'live' || tone === 'quiet', label = SETTLED[work.state];
  const meta = tone === 'quiet' ? `No news for ${minutes(view.now - work.updatedAt)}` : active ? minutes(view.now - work.startedAt) : clock(work.updatedAt);
  const note = active && work.asked && work.doing ? '' : work.text ? `<span class="turn-work-text">${label ? `<b>${label}.</b> ` : active && work.asked ? '<b>Asked:</b> ' : ''}${escape(work.text)}</span>` : label ? `<span class="turn-work-text"><b>${label}</b></span>` : '';
  return `<li data-id="${escape(work.id)}" data-tone="${tone}"><button type="button" data-action="open-lead-child" data-task="${escape(view.sessionId)}" data-child="${escape(work.id)}" title="Open everything this agent did">`
    + `<span class="turn-work-name"><strong>${escape(work.name)}</strong><span>${meta}</span></span>${active && work.doing ? `<span class="turn-work-doing"><b>Now:</b> ${escape(work.doing)}</span>` : ''}${note}</button></li>`;
}

export function workHtml(works: readonly Work[], view: WorkView): string {
  const rows = works.map(work => ({ work, tone: toneOf(work, view.now) }));
  const pick = (...tones: Tone[]) => tones.flatMap(tone => rows.filter(row => row.tone === tone));
  const recent = (list: typeof rows) => list.slice().sort((a, b) => b.work.updatedAt - a.work.updatedAt);
  const active = pick('waiting', 'quiet', 'live'), stopped = recent(pick('stopped')), fixes = recent(pick('fixes')), done = recent(pick('done'));
  const list = (items: typeof rows) => `<ol>${items.map(row => rowHtml(row.work, row.tone, view)).join('')}</ol>`;
  const group = (title: string, items: typeof rows) => items.length ? `<h3>${title}</h3>${list(items)}` : '';
  const waiting = Math.max(view.needsYou, pick('waiting').length), quiet = pick('quiet').length;
  const counts = [active.length > quiet && `${active.length - quiet} ${active.length - quiet === 1 ? 'agent' : 'agents'} working`, quiet && `${quiet} quiet`, stopped.length && `${stopped.length} stopped`, fixes.length && `${fixes.length} asked for fixes`, done.length && `${done.length} done`].filter(Boolean).join(' · ');
  const headline = waiting ? `${waiting} waiting for you` : view.running ? 'Working. Nothing needs you.' : active.length ? `${active.length} still working` : view.ending || (stopped.length ? `Finished, ${stopped.length} stopped early` : 'Finished');
  const request = plainLine(view.request), latest = view.latest && plainLine(view.latest.text);
  return (request ? `<p class="turn-work-request" title="${escape(request)}"><b>You asked:</b> ${escape(request)}</p>` : '')
    + `<p class="turn-work-summary"${waiting ? ' data-waiting' : ''}>${headline}</p>`
    + (latest ? `<p class="turn-work-latest">${escape(latest)}</p><small>${clock(view.latest!.at)}${view.running ? `, ${minutes(view.now - view.latest!.at)} ago` : ''}</small>` : '')
    + (works.length ? `<div class="turn-work-cane" aria-hidden="true">${[...active, ...stopped, ...fixes, ...done].map(row => `<i data-tone="${row.tone}"></i>`).join('')}</div><small>${counts}</small>` : '')
    + group('Agents working now', active) + group('Stopped before finishing', stopped) + group('Reviews that asked for fixes', fixes) + group('Done', done.slice(0, RECENT_DONE))
    + (done.length > RECENT_DONE ? `<details class="turn-work-more"${view.allOpen ? ' open' : ''}><summary>${done.length - RECENT_DONE} more done</summary>${list(done.slice(RECENT_DONE))}</details>` : '');
}
