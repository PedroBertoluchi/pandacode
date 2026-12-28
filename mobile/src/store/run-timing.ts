import type { InboxRow } from './inbox.ts';

const PHASES = ['tool', 'model', 'decision', 'other', 'finished'] as const;
type Phase = typeof PHASES[number];

export interface Times {
  toolMs: number;
  modelMs: number;
  decisionMs: number;
  totalMs: number;
  otherMs: number;
}

export interface Timing extends Omit<Times, 'otherMs'> {
  startedAt: number;
  receivedAt: number;
  phase: Phase;
  toolName?: string;
}

const milliseconds = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function olderTiming(candidate: Timing, current: Timing): boolean {
  return candidate.startedAt < current.startedAt || (candidate.startedAt === current.startedAt &&
    (candidate.totalMs < current.totalMs || (current.phase === 'finished' && candidate.phase !== 'finished')));
}

export function acceptTiming(previous: Timing | undefined, raw: unknown, receivedAt: number): Timing | undefined {
  if (!raw || typeof raw !== 'object') return previous;
  const { startedAt, totalMs, toolMs, modelMs, decisionMs, phase, toolName } = raw as Partial<Timing>;
  if (!milliseconds(startedAt) || !milliseconds(totalMs) || !milliseconds(toolMs) || !milliseconds(modelMs) ||
    !milliseconds(decisionMs) || toolMs + modelMs + decisionMs > totalMs || !phase || !PHASES.includes(phase)) return previous;
  const name = phase === 'tool' && typeof toolName === 'string' ? toolName.slice(0, 80) || undefined : undefined;
  const timing = { startedAt, totalMs, toolMs, modelMs, decisionMs, phase, toolName: name, receivedAt };
  if (previous && (olderTiming(timing, previous) || (startedAt === previous.startedAt &&
    totalMs === previous.totalMs && phase === previous.phase && name === previous.toolName))) return previous;
  return timing;
}

export function timesAt(timing: Timing, now: number, online: boolean): Times {
  const extra = online && timing.phase !== 'finished' ? Math.max(0, now - timing.receivedAt) : 0;
  const toolMs = timing.toolMs + (timing.phase === 'tool' ? extra : 0);
  const modelMs = timing.modelMs + (timing.phase === 'model' ? extra : 0);
  const decisionMs = timing.decisionMs + (timing.phase === 'decision' ? extra : 0);
  const totalMs = timing.totalMs + extra;
  return { toolMs, modelMs, decisionMs, totalMs, otherMs: totalMs - toolMs - modelMs - decisionMs };
}

export type TimedRow = Pick<InboxRow, 'task' | 'run' | 'deviceId' | 'computer' | 'online'>;
const emptyTimes = (): Times => ({ toolMs: 0, modelMs: 0, decisionMs: 0, totalMs: 0, otherMs: 0 });
export interface Totals { count: number; measured: number; times: Times }

function addRow(total: Totals, row: TimedRow, now: number) {
  total.count++;
  if (!row.run.timing) return;
  const times = timesAt(row.run.timing, now, row.online);
  total.measured++;
  for (const field of Object.keys(times) as (keyof Times)[]) total.times[field] += times[field];
}

export function sumActivity(rows: readonly TimedRow[], now: number): Totals {
  const total = { count: 0, measured: 0, times: emptyTimes() };
  for (const row of rows) addRow(total, row, now);
  return total;
}

export interface ProjectActivity extends Totals {
  key: string;
  name: string;
  computer: string;
}

export function projectActivity(rows: readonly TimedRow[], now: number): ProjectActivity[] {
  const projects = new Map<string, ProjectActivity>();
  const seen = new Set<string>();
  for (const row of rows) {
    const { task, deviceId, computer } = row;
    const id = `${deviceId}/${task.sessionId}`;
    if (task.chat || !task.projectId || seen.has(id)) continue;
    seen.add(id);
    const key = `${deviceId}/${task.projectId}`;
    let project = projects.get(key);
    if (!project) {
      project = { key, name: task.projectName, computer, count: 0, measured: 0, times: emptyTimes() };
      projects.set(key, project);
    }
    addRow(project, row, now);
  }
  return [...projects.values()].sort((a, b) => b.times.totalMs - a.times.totalMs || a.name.localeCompare(b.name));
}
