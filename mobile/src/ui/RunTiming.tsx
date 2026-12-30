import { useMemo, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, View, type ColorValue, type StyleProp, type ViewStyle } from 'react-native';
import { elapsedLabel } from '../store/inbox.ts';
import { phaseTone, projectActivity, splitSeconds, sumActivity, timesAt, type PhaseTone, type TimedRow, type Times, type Timing } from '../store/run-timing.ts';
import { toolKind } from '../store/trace.ts';
import { Icon } from './Icon.tsx';
import { traceIcon } from './Trace.tsx';
import { Chevron, geometry, PressScale, type } from './ds/index.ts';
import { useColors } from './theme.ts';

let timingNow = Date.now();
let timingInterval: ReturnType<typeof setInterval> | undefined;
const timingListeners = new Set<() => void>();

function refreshTimingClock() {
  timingNow = Date.now();
  for (const listener of timingListeners) listener();
}

function subscribeTimingClock(listener: () => void) {
  timingListeners.add(listener);
  if (timingInterval === undefined) {
    timingNow = Date.now();
    timingInterval = setInterval(refreshTimingClock, 15_000);
  }
  return () => {
    timingListeners.delete(listener);
    if (!timingListeners.size && timingInterval !== undefined) {
      clearInterval(timingInterval);
      timingInterval = undefined;
    }
  };
}

const timingSnapshot = () => timingNow;
const noClock = () => () => {};
export const useTimingNow = (ticking: boolean) => useSyncExternalStore(
  ticking ? subscribeTimingClock : noClock, timingSnapshot, timingSnapshot,
);

export function ActivityIcon({ tool, team, size = 14, color }: { tool?: string; team?: boolean; size?: number; color: ColorValue }) {
  const glyph = tool ? traceIcon(toolKind(tool)) : team ? { ios: 'person.2', android: 'group' } as const : { ios: 'brain', android: 'psychology' } as const;
  return <Icon {...glyph} size={size} color={color} />;
}

const duration = (ms: number) => ms < 60_000 ? Math.floor(ms / 1_000) + 's' : elapsedLabel(ms);

function formattedParts(times: Times): [string, string][] {
  if (times.totalMs >= 60_000) {
    const parts: [string, number][] = [['Tools', times.toolMs], ['Model est.', times.modelMs], ['Your decision', times.decisionMs]];
    if (times.otherMs >= 1000) parts.push(['Other', times.otherMs]);
    parts.push(['Total', times.totalMs]);
    return parts.map(([name, ms]) => [name, duration(ms)]);
  }
  const s = splitSeconds(times);
  const parts: [string, string][] = [['Tools', s.tool + 's'], ['Model est.', s.model + 's'], ['Your decision', s.decision + 's']];
  if (s.other > 0) parts.push(['Other', s.other + 's']);
  parts.push(['Total', s.total + 's']);
  return parts;
}

const PART_TONES: Record<string, PhaseTone> = {
  Tools: phaseTone('tool'), 'Model est.': phaseTone('model'), 'Your decision': phaseTone('decision'),
};

export const timingLabel = (times: Times) => formattedParts(times).map(([name, text]) => name.replace('Model est.', 'Model estimate') + ' ' + text).join(', ');

export function TimingValues({ times, coverage, style }: { times: Times; coverage?: string; style?: StyleProp<ViewStyle> }) {
  const colors = useColors();
  const label = timingLabel(times);
  return (
    <View style={[styles.values, style]} accessible accessibilityLabel={coverage ? label + ', ' + coverage : label}>
      {formattedParts(times).map(([name, text]) => (
        <View key={name} style={styles.stat}>
          <Text style={[type.footnote, { color: colors[PART_TONES[name] ?? 'muted'] }]}>{name}</Text>
          <Text style={[type.footnote, styles.number, { color: colors.text }]}>{text}</Text>
        </View>
      ))}
      {!!coverage && <Text style={[type.footnote, { color: colors.muted }]}>{coverage}</Text>}
    </View>
  );
}

export function RunTiming({ sample, online, style }: { sample?: Timing; online: boolean; style?: StyleProp<ViewStyle> }) {
  const now = useTimingNow(online && !!sample && sample.phase !== 'finished');
  return sample ? <TimingValues times={timesAt(sample, now, online)} style={style} /> : null;
}

const ticking = (rows: readonly TimedRow[]) => rows.some(row => row.online && row.run.timing && row.run.timing.phase !== 'finished');

export function SectionTiming({ rows }: { rows: readonly TimedRow[] }) {
  const now = useTimingNow(ticking(rows));
  const total = sumActivity(rows, now);
  if (!total.measured) return null;
  const coverage = total.measured < total.count ? total.measured + '/' + total.count + ' measured' : undefined;
  return <TimingValues times={total.times} coverage={coverage} style={styles.section} />;
}

export function ProjectTiming({ rows }: { rows: readonly TimedRow[] }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const now = useTimingNow(open && ticking(rows));
  const projects = useMemo(() => open ? projectActivity(rows, now) : [], [rows, now, open]);
  if (!rows.some(row => !row.task.chat && !!row.task.projectId && !!row.run.timing)) return null;

  return (
    <View style={[styles.projects, { borderColor: colors.border, backgroundColor: colors.card }]}>
      <PressScale scale={1} onPress={() => { if (!open) refreshTimingClock(); setOpen(!open); }} accessibilityRole="button" accessibilityState={{ expanded: open }} style={styles.trigger}>
        <Icon ios="chart.bar" android="bar_chart" size={16} color={colors.text} />
        <Text style={[type.subheadMedium, styles.title, { color: colors.text }]}>Time by project</Text>
        <Chevron expanded={open} />
      </PressScale>
      {open && (
        <View style={styles.projectsBody}>
          <Text style={[type.footnote, { color: colors.muted }]}>Latest turn per listed task. Parallel tasks add to the total.</Text>
          {projects.map(project => (
            <View key={project.key} style={[styles.project, { borderColor: colors.border }]}>
              <Text style={[type.subheadMedium, { color: colors.text }]}>{project.name}</Text>
              <Text style={[type.footnote, { color: colors.muted }]}>{project.computer}{' · '}{project.measured}/{project.count} measured</Text>
              {project.measured > 0 && <TimingValues times={project.times} />}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  values: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 10, rowGap: 3, alignItems: 'baseline' },
  stat: { flexDirection: 'row', alignItems: 'baseline', gap: 4 },
  number: { fontVariant: ['tabular-nums'], fontWeight: '600' },
  section: { paddingHorizontal: 12, paddingBottom: 8 },
  projects: { borderRadius: geometry.cardRadius, borderWidth: StyleSheet.hairlineWidth, marginBottom: 10 },
  trigger: { minHeight: 44, paddingHorizontal: 12, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { flex: 1 },
  projectsBody: { paddingHorizontal: 12, paddingBottom: 8, gap: 8 },
  project: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8, gap: 3 },
});
