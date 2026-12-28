use crate::providers::AgentEvent;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

const RECENT_RUNS: usize = 500;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    #[default]
    Other,
    Model,
    Tool,
    Decision,
    Finished,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    started_at: i64,
    total_ms: u64,
    tool_ms: u64,
    model_ms: u64,
    decision_ms: u64,
    phase: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_name: Option<String>,
}

#[derive(Default)]
pub(super) struct RunTimings {
    runs: HashMap<String, RunTiming>,
}

struct RunTiming {
    run_id: String,
    started: Instant,
    started_at: i64,
    since: Instant,
    phase: Phase,
    model: bool,
    durations: [Duration; 3],
    tools: Vec<(String, String)>,
    decisions: HashSet<(bool, String)>,
}

fn millis(duration: Duration) -> u64 {
    duration.as_millis().min(u64::MAX as u128) as u64
}

impl RunTiming {
    fn transition(&mut self, phase: Phase, now: Instant) {
        if phase == self.phase {
            return;
        }
        self.durations = self.durations_at(now);
        self.phase = phase;
        self.since = now;
    }

    fn durations_at(&self, now: Instant) -> [Duration; 3] {
        let mut durations = self.durations;
        let index = match self.phase {
            Phase::Tool => 0,
            Phase::Model => 1,
            Phase::Decision => 2,
            Phase::Other | Phase::Finished => return durations,
        };
        durations[index] += now.saturating_duration_since(self.since);
        durations
    }

    fn snapshot(&self, now: Instant) -> Snapshot {
        let now = if self.phase == Phase::Finished {
            self.since
        } else {
            now
        };
        let [tool_ms, model_ms, decision_ms] = self.durations_at(now).map(millis);
        Snapshot {
            started_at: self.started_at,
            total_ms: millis(now.saturating_duration_since(self.started)),
            tool_ms,
            model_ms,
            decision_ms,
            phase: self.phase,
            tool_name: self
                .tools
                .last()
                .filter(|_| self.phase == Phase::Tool)
                .map(|(_, name)| name.clone()),
        }
    }

    fn apply(&mut self, event: &AgentEvent, now: Instant) -> Option<Snapshot> {
        if self.phase == Phase::Finished {
            return None;
        }

        let mut tool_changed = false;
        match event.kind.as_str() {
            "turn_start" | "message_start" | "thinking" | "text" => self.model = true,
            "status"
                if matches!(
                    event.text.as_str(),
                    "Thinking" | "Thinking…" | "Generating response"
                ) =>
            {
                self.model = true
            }
            "turn_complete" | "limited" => {
                self.model = false;
                self.tools.clear();
            }
            "tool" => {
                let tool = event.tool.as_ref()?;
                let previous = self.tools.last().map(|(id, _)| id.clone());
                if tool.status == "running" {
                    self.model = true;
                    if !self.tools.iter().any(|(id, _)| id == &tool.id) {
                        self.tools
                            .push((tool.id.clone(), tool.name.chars().take(80).collect()));
                    }
                } else {
                    self.tools.retain(|(id, _)| id != &tool.id);
                }
                tool_changed = previous.as_ref() != self.tools.last().map(|(id, _)| id);
            }
            "approval" | "input_request" | "approval_cancelled" | "input_cancelled" => {
                let id = event.request_id.as_ref()?;
                let request = (event.kind.starts_with("approval"), id.clone());
                if matches!(event.kind.as_str(), "approval" | "input_request") {
                    self.decisions.insert(request);
                } else {
                    self.decisions.remove(&request);
                }
            }
            _ => return None,
        }

        let phase = if !self.decisions.is_empty() {
            Phase::Decision
        } else if !self.tools.is_empty() {
            Phase::Tool
        } else if self.model {
            Phase::Model
        } else {
            Phase::Other
        };
        let changed = phase != self.phase || (phase == Phase::Tool && tool_changed);
        self.transition(phase, now);
        changed.then(|| self.snapshot(now))
    }
}

impl RunTimings {
    pub(super) fn start(
        &mut self,
        session: &str,
        run_id: &str,
        started: Instant,
        started_at: i64,
    ) -> Snapshot {
        let run = RunTiming {
            run_id: run_id.into(),
            started,
            started_at,
            since: started,
            phase: Phase::Other,
            model: false,
            durations: Default::default(),
            tools: Vec::new(),
            decisions: HashSet::new(),
        };
        let snapshot = run.snapshot(Instant::now());
        self.runs.insert(session.into(), run);
        snapshot
    }

    pub(super) fn apply(&mut self, event: &AgentEvent, now: Instant) -> Option<Snapshot> {
        self.runs.get_mut(&event.session_id)?.apply(event, now)
    }

    pub(super) fn snapshot(&self, session: &str, now: Instant) -> Option<Snapshot> {
        Some(self.runs.get(session)?.snapshot(now))
    }

    pub(super) fn finish(&mut self, session: &str, run_id: &str, now: Instant) -> Option<Snapshot> {
        let run = self.runs.get_mut(session)?;
        if run.run_id != run_id || run.phase == Phase::Finished {
            return None;
        }
        run.transition(Phase::Finished, now);
        run.tools.clear();
        run.decisions.clear();
        let snapshot = run.snapshot(now);
        if self.runs.len() > RECENT_RUNS {
            if let Some(oldest) = self
                .runs
                .iter()
                .filter(|(_, run)| run.phase == Phase::Finished)
                .min_by_key(|(_, run)| run.since)
                .map(|(id, _)| id.clone())
            {
                self.runs.remove(&oldest);
            }
        }
        Some(snapshot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::ToolActivity;

    #[test]
    fn overlapping_tools_and_decisions_divide_the_host_clock_once() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut runs = RunTimings::default();
        runs.start("session", "first", start, 1000);
        let mut event = crate::event("session", "turn_start", "");
        runs.apply(&event, at(2));
        for (time, id) in [(4, "tool-a"), (5, "tool-b")] {
            event.kind = "tool".into();
            event.tool = Some(ToolActivity {
                id: id.into(),
                name: "Bash".into(),
                status: "running".into(),
                ..serde_json::from_value(serde_json::json!({
                    "id": "", "name": "", "status": "", "input": "", "output": ""
                }))
                .unwrap()
            });
            assert_eq!(runs.apply(&event, at(time)).unwrap().phase, Phase::Tool);
        }
        for (time, kind) in [
            (6, "approval"),
            (7, "input_request"),
            (8, "approval_cancelled"),
            (9, "input_cancelled"),
        ] {
            event.kind = kind.into();
            event.request_id = Some("same-id".into());
            runs.apply(&event, at(time));
        }
        event.kind = "tool".into();
        let tool = event.tool.as_mut().unwrap();
        tool.status = "completed".into();
        runs.apply(&event, at(10));
        event.tool.as_mut().unwrap().id = "tool-a".into();
        runs.apply(&event, at(11));
        let final_times = runs.finish("session", "first", at(12)).unwrap();
        assert_eq!(
            (
                final_times.tool_ms,
                final_times.model_ms,
                final_times.decision_ms,
                final_times.total_ms
            ),
            (4000, 3000, 3000, 12000)
        );
        assert_eq!(runs.snapshot("session", at(100)).unwrap().total_ms, 12000);
        runs.start("session", "second", at(14), 15000);
        assert!(runs.finish("session", "first", at(15)).is_none());
        assert_eq!(runs.snapshot("session", at(15)).unwrap().total_ms, 1000);
    }
}
