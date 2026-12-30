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
  runtimeId?: string;
  runNumber?: number;
  receivedAt: number;
  phase: Phase;
  toolName?: string;
}

export type PhaseTone = 'warning' | 'info' | 'team' | 'muted';

export function phaseTone(phase: Phase | undefined, tool?: string): PhaseTone {
  if (phase === 'decision') return 'team';
  if (phase === 'other' || phase === 'finished') return 'muted';
  return phase === 'tool' || (!phase && tool) ? 'warning' : 'info';
}

const milliseconds = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function compareTimingRuns(candidate: Timing, current: Timing): number {
  if (candidate.runNumber !== undefined) {
    if (current.runNumber === undefined || candidate.runtimeId !== current.runtimeId) return 1;
    return candidate.runNumber - current.runNumber;
  }
  return candidate.startedAt - current.startedAt;
}

export function olderTiming(candidate: Timing, current: Timing): boolean {
  const order = compareTimingRuns(candidate, current);
  return order < 0 || (order === 0 &&
    (candidate.totalMs < current.totalMs || (current.phase === 'finished' && candidate.phase !== 'finished')));
}

export function acceptTiming(previous: Timing | undefined, raw: unknown, receivedAt: number): Timing | undefined {
  if (!raw || typeof raw !== 'object') return previous;
  const { startedAt, totalMs, toolMs, modelMs, decisionMs, phase, toolName, runtimeId, runNumber } = raw as Partial<Timing>;
  if (!milliseconds(startedAt) || !milliseconds(totalMs) || !milliseconds(toolMs) || !milliseconds(modelMs) ||
    !milliseconds(decisionMs) || toolMs + modelMs + decisionMs > totalMs || !phase || !PHASES.includes(phase)) return previous;
  const name = phase === 'tool' && typeof toolName === 'string' ? toolName.slice(0, 80) || undefined : undefined;
  const order = typeof runtimeId === 'string' && runtimeId.length > 0 && runtimeId.length <= 36 &&
    milliseconds(runNumber) && runNumber > 0 ? { runtimeId, runNumber } : {};
  const timing = { startedAt, totalMs, toolMs, modelMs, decisionMs, phase, toolName: name, receivedAt, ...order };
  if (previous && (olderTiming(timing, previous) || (compareTimingRuns(timing, previous) === 0 && startedAt === previous.startedAt &&
    timing.runtimeId === previous.runtimeId && timing.runNumber === previous.runNumber &&
    totalMs === previous.totalMs && toolMs === previous.toolMs && modelMs === previous.modelMs && decisionMs === previous.decisionMs &&
    phase === previous.phase && name === previous.toolName))) return previous;
  return timing;
}

export function elapsedAt(timing: Timing, now: number, online: boolean): number {
  return timing.totalMs + (online && timing.phase !== 'finished' ? Math.max(0, now - timing.receivedAt) : 0);
}

export function timesAt(timing: Timing, now: number, online: boolean): Times {
  const totalMs = elapsedAt(timing, now, online);
  const extra = totalMs - timing.totalMs;
  const toolMs = timing.toolMs + (timing.phase === 'tool' ? extra : 0);
  const modelMs = timing.modelMs + (timing.phase === 'model' ? extra : 0);
  const decisionMs = timing.decisionMs + (timing.phase === 'decision' ? extra : 0);
  return { toolMs, modelMs, decisionMs, totalMs, otherMs: totalMs - toolMs - modelMs - decisionMs };
}

export function splitSeconds(times: Times): { tool: number; model: number; decision: number; other: number; total: number } {
  const total = Math.floor(Math.max(0, times.totalMs) / 1_000);
  const keys = ['tool', 'model', 'decision', 'other'] as const;
  const rows = keys.map((key, idx) => {
    const exact = Math.max(0, times[(key + 'Ms') as keyof Times]) / 1_000;
    const base = Math.floor(exact);
    return { key, base, frac: exact - base, idx };
  });
  const deficit = total - rows.reduce((sum, row) => sum + row.base, 0);
  if (deficit > 0) {
    const ranked = [...rows].filter(row => row.frac > 0).sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    for (let i = 0; i < deficit && i < ranked.length; i++) ranked[i].base += 1;
  }
  return { tool: rows[0].base, model: rows[1].base, decision: rows[2].base, other: rows[3].base, total };
}

export interface TimedRow {
  task: { projectId: string; projectName: string; sessionId: string; chat?: boolean };
  run: { timing?: Timing };
  deviceId: string;
  computer: string;
  online: boolean;
}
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
