import { acceptTiming, elapsedAt, timesAt, type Timing } from '../mobile/src/store/run-timing.ts';
import { escape, icon } from './dom';
import { formatDuration } from './turn-activity';

const samples = new Map<string, Timing>();
const phaseNames = { model: 'Agent', tool: 'Tool', decision: 'Your decision', other: 'Other', finished: 'Finished' } as const;
const phaseIcons = { model: 'chip', tool: 'terminal', decision: 'help', other: 'clock', finished: 'check' } as const;
const parts = [
  { key: 'toolMs', label: 'Tool', phase: 'tool' },
  { key: 'modelMs', label: 'Agent (est.)', phase: 'model' },
  { key: 'decisionMs', label: 'Your decision', phase: 'decision' },
  { key: 'otherMs', label: 'Other', phase: 'other' },
] as const;

export function runTiming(id: string): Timing | undefined { return samples.get(id); }

export function receiveRunTiming(id: string, raw: unknown, now: number): Timing | undefined {
  const previous = samples.get(id);
  const sample = acceptTiming(previous, raw, now);
  if (!sample || sample === previous) return undefined;
  if (samples.size >= 500 && !previous) {
    const oldest = [...samples].find(([, item]) => item.phase === 'finished')?.[0] ?? samples.keys().next().value;
    if (oldest) samples.delete(oldest);
  }
  samples.set(id, sample);
  return sample;
}

function clock(timing: Timing | undefined, startedAt: number, now: number, online: boolean) {
  const elapsed = formatDuration(timing ? elapsedAt(timing, now, online) : now - startedAt);
  const phase = timing?.phase;
  const name = phase ? phaseNames[phase] : 'Working';
  const tool = timing?.toolName ? ' · ' + timing.toolName : '';
  return { elapsed, phase, label: name + tool + ' · ' + elapsed };
}

export function taskRunClock(id: string, timing: Timing | undefined, startedAt: number, now: number, online: boolean, deviceId?: string) {
  const { elapsed, phase, label } = clock(timing, startedAt, now, online);
  const markup = `<span class="task-age task-runtime" data-session-id="${escape(id)}" data-remote-device="${escape(deviceId ?? '')}" data-started-at="${startedAt}" data-timing-phase="${phase ?? ''}" data-clock-label="${escape(label)}" title="${escape(label)}"><span class="task-runtime-icon" aria-hidden="true">${icon(phase ? phaseIcons[phase] : 'clock')}</span><span class="task-runtime-value">${elapsed}</span></span>`;
  return { elapsed, label, markup };
}

function writeText(element: Element | null, text: string): void {
  if (element && element.textContent !== text) element.textContent = text;
}

export function updateTaskRunClock(timer: HTMLElement, now: number, online: boolean): void {
  const { elapsed, phase, label } = clock(runTiming(timer.dataset.sessionId ?? ''), Number(timer.dataset.startedAt), now, online);
  if (timer.dataset.timingPhase !== (phase ?? '')) {
    timer.dataset.timingPhase = phase ?? '';
    const glyph = timer.querySelector('.task-runtime-icon');
    if (glyph) glyph.innerHTML = icon(phase ? phaseIcons[phase] : 'clock');
  }
  const previous = timer.dataset.clockLabel;
  if (previous === label) return;
  writeText(timer.querySelector('.task-runtime-value'), elapsed);
  timer.dataset.clockLabel = timer.title = label;
  const row = timer.closest<HTMLElement>('.task-item');
  if (!row || !previous) return;
  if (row.ariaLabel?.endsWith(' · ' + previous)) row.ariaLabel = row.ariaLabel.slice(0, -previous.length) + label;
  if (row.dataset.tip?.endsWith(' · ' + previous)) row.dataset.tip = row.dataset.tip.slice(0, -previous.length) + label;
}

export function paintRunTimingPanel(target: HTMLElement, id: string, now: number, online: boolean, running: boolean): void {
  const timing = runTiming(id);
  if (!timing) {
    const text = id ? 'Time breakdown unavailable for this task.' : 'Open a task to see its time.';
    if (!target.querySelector('.run-timing-empty') || target.textContent !== text) {
      target.innerHTML = `<div class="inspector-empty run-timing-empty">${text}</div>`;
    }
    return;
  }
  let panel = target.querySelector<HTMLElement>('.run-timing-panel');
  if (panel?.dataset.sessionId !== id) {
    target.innerHTML = `<section class="run-timing-panel" aria-label="Turn time" data-session-id="${escape(id)}">
      <div class="run-timing-total"><span>Total</span><span class="run-timing-sum" data-time-value="totalMs"></span></div>
      <div class="run-timing-meter" aria-hidden="true">${parts.map(part => `<span data-time-part="${part.key}" data-timing-phase="${part.phase}"></span>`).join('')}</div>
      <dl>${parts.map(part => `<div><dt data-timing-phase="${part.phase}">${icon(phaseIcons[part.phase])}${part.label}</dt><dd data-time-value="${part.key}"></dd></div>`).join('')}</dl>
      <small class="run-timing-offline" hidden>Offline · last reported times</small>
    </section>`;
    panel = target.querySelector<HTMLElement>('.run-timing-panel')!;
  }
  const times = timesAt(timing, now, online && running);
  writeText(panel.querySelector('[data-time-value="totalMs"]'), formatDuration(times.totalMs));
  for (const { key } of parts) {
    writeText(panel.querySelector(`[data-time-value="${key}"]`), formatDuration(times[key]));
    const segment = panel.querySelector<HTMLElement>(`[data-time-part="${key}"]`)!;
    const size = String(times.totalMs ? times[key] / times.totalMs : 0);
    if (segment.style.flexGrow !== size) segment.style.flexGrow = size;
  }
  const notice = panel.querySelector<HTMLElement>('.run-timing-offline')!;
  const hidden = online || timing.phase === 'finished';
  if (notice.hidden !== hidden) notice.hidden = hidden;
}
