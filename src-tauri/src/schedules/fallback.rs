//! Automatic provider fallback chains for scheduled runs when a provider cannot serve
//! the run (usage limit, expired login, outage), before or during it.

use super::{settings, TaskSchedule};
use crate::{providers::failure::FailureClass, storage::Store};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex};
use tauri::{Emitter, Manager};

pub(crate) const MAX_FALLBACKS: usize = 8;
const MAX_REASON_CHARS: usize = 240;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentFallback {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgentTarget {
    pub provider: String,
    pub model: String,
    pub effort: Option<String>,
}

impl AgentTarget {
    pub(crate) fn new(provider: impl Into<String>, model: impl Into<String>, effort: Option<String>) -> Self {
        Self {
            provider: provider.into(),
            model: model.into(),
            effort: effort.map(|value| value.trim().to_owned()).filter(|value| !value.is_empty()),
        }
    }

    pub(crate) fn from_fallback(fallback: &AgentFallback) -> Self {
        Self::new(&fallback.provider, &fallback.model, fallback.effort.clone())
    }

    /// Human-readable label logged in run history and handoff notes.
    pub(crate) fn label(&self) -> String {
        match self.effort.as_deref() {
            Some(effort) if !effort.is_empty() => format!("{} · {} ({effort})", self.provider, self.model),
            _ => format!("{} · {}", self.provider, self.model),
        }
    }
}

/// Whether `error` means `provider` itself cannot serve the run: a usage limit, a login that
/// ran out, a provider outage or a harness that is not installed. Any other failure belongs to
/// the work (a missing folder included) and would fail the same way on every agent.
pub(crate) fn provider_is_down(provider: &str, error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    !lower.contains("folder is unavailable")
        && !crate::providers::failure::no_internet(error)
        && (crate::providers::failure::classify(provider, error) != FailureClass::Other
            || crate::claude_reserve::confirmed_limit(error)
            || lower.contains("not installed"))
}

/// Returns the effective fallback chain for a schedule: its own override when
/// explicitly set (`Some`, including empty `[]` to opt out), otherwise the
/// project's default chain from `SchedulerSettings`.
pub(crate) fn resolve_chain(store: &Store, schedule: &TaskSchedule) -> Vec<AgentTarget> {
    if let Some(custom) = &schedule.fallback_chain {
        return custom.iter().map(AgentTarget::from_fallback).collect();
    }
    settings(store)
        .ok()
        .and_then(|s| s.project_fallback_chains.get(&schedule.project_id).cloned())
        .unwrap_or_default()
        .iter()
        .map(AgentTarget::from_fallback)
        .collect()
}

/// Ordered fallback targets after `primary`, removing duplicates and any entry
/// identical to `primary`.
pub(crate) fn remaining_after(primary: &AgentTarget, chain: &[AgentTarget]) -> VecDeque<AgentTarget> {
    let mut seen = vec![primary.clone()];
    let mut out = VecDeque::new();
    for entry in chain {
        if !seen.contains(entry) {
            seen.push(entry.clone());
            out.push_back(entry.clone());
        }
    }
    out
}

/// Short, bounded handoff note prepended when retrying on a fallback provider.
pub(crate) fn handoff_note(from: &AgentTarget, to: &AgentTarget, reason: &str) -> String {
    let clean = reason.split_whitespace().collect::<Vec<_>>().join(" ");
    let clipped: String = clean.chars().take(MAX_REASON_CHARS).collect();
    let suffix = if clean.chars().count() > MAX_REASON_CHARS { "…" } else { "" };
    let why = if clipped.is_empty() { String::new() } else { format!(" ({clipped}{suffix})") };
    format!(
        "[Scheduled run fallback: {} could not finish this run{why}. Continue it on {}. Part of the work may already be done: check the conversation, files and external systems first, and never repeat a message, payment, publication or other external action that already happened.]",
        from.label(),
        to.label()
    )
}

/// Whether `session_id` is already held by a rate/quota limit on `target.provider`
/// with no alternate pooled account available.
pub(crate) fn is_target_currently_limited(
    store: &Store,
    session_id: &str,
    target: &AgentTarget,
    now: i64,
) -> bool {
    let Ok(session) = store.session(session_id) else {
        return false;
    };
    if session.provider != target.provider || session.limited_at.is_none() {
        return false;
    }
    if session.limited_until.is_some_and(|until| until <= now) {
        return false;
    }
    if crate::account_pool::enabled(&target.provider) {
        let member = crate::account_pool::member(session_id, &target.provider);
        return !crate::account_pool::has_alternative(&target.provider, &member);
    }
    true
}

#[derive(Debug, Clone)]
pub(crate) struct ActiveFallbackRun {
    pub schedule: TaskSchedule,
    pub manual: bool,
    pub prompt: String,
    /// The exact message sent, which tells this run's turn from any other turn of the thread.
    pub sent: String,
    pub current: AgentTarget,
    pub remaining: VecDeque<AgentTarget>,
    pub turn_message_id: Option<i64>,
}

#[derive(Debug, Clone)]
pub(crate) struct FallbackRetry {
    pub schedule: TaskSchedule,
    pub manual: bool,
    pub prompt: String,
    pub failed: AgentTarget,
    pub error: String,
    pub remaining: VecDeque<AgentTarget>,
}

static ACTIVE_RUNS: LazyLock<Mutex<HashMap<String, ActiveFallbackRun>>> = LazyLock::new(Default::default);

pub(crate) fn register_pending(session_id: &str, run: ActiveFallbackRun) {
    if run.remaining.is_empty() {
        clear_pending(session_id);
        return;
    }
    if let Ok(mut map) = ACTIVE_RUNS.lock() {
        map.insert(session_id.to_owned(), run);
    }
}

/// Ties the pending chain to the turn that carries its message; another message admitted first
/// (the user's, say) leaves it alone.
pub(crate) fn bind_turn(session_id: &str, turn_message_id: i64, text: &str) {
    if turn_message_id <= 0 {
        return;
    }
    if let Ok(mut map) = ACTIVE_RUNS.lock() {
        if let Some(entry) = map.get_mut(session_id).filter(|entry| entry.turn_message_id.is_none() && entry.sent == text) {
            entry.turn_message_id = Some(turn_message_id);
        }
    }
}

/// Forgets the chain of a message that was not accepted.
pub(crate) fn clear_pending(session_id: &str) {
    if let Ok(mut map) = ACTIVE_RUNS.lock() {
        map.remove(session_id);
    }
}

/// Checks whether a finished run belongs to a tracked scheduled run with remaining
/// fallback candidates. Always removes the entry for `turn_message_id` when finished.
/// Returns `Some(FallbackRetry)` only when the provider could not serve the run and at
/// least one fallback candidate remains.
pub(crate) fn take_retry(
    session_id: &str,
    turn_message_id: i64,
    successful: bool,
    was_stopped: bool,
    limited: bool,
    error: Option<&str>,
) -> Option<FallbackRetry> {
    let entry = {
        let mut map = ACTIVE_RUNS.lock().ok()?;
        if map.get(session_id)?.turn_message_id != Some(turn_message_id) {
            return None;
        }
        map.remove(session_id)?
    };
    if successful || was_stopped || entry.remaining.is_empty() {
        return None;
    }
    let error_text = error.unwrap_or_default();
    if !limited && !provider_is_down(&entry.current.provider, error_text) {
        return None;
    }
    let reason = if !error_text.trim().is_empty() {
        error_text.to_owned()
    } else {
        "provider usage limit reached".to_owned()
    };
    Some(FallbackRetry {
        schedule: entry.schedule,
        manual: entry.manual,
        prompt: entry.prompt,
        failed: entry.current,
        error: reason,
        remaining: entry.remaining,
    })
}

/// Switches `session_id` to `next`, clearing any stale limit from a previous provider.
pub(super) fn switch_session(store: &Store, session_id: &str, next: &AgentTarget) -> crate::Result<()> {
    let previous = store.session(session_id).ok().map(|s| s.provider);
    store.configure_with_effort(session_id, &next.provider, &next.model, None, next.effort.as_deref())?;
    if previous.as_deref() != Some(next.provider.as_str()) {
        store.clear_usage_limit(session_id)?;
    }
    Ok(())
}

/// Why a run whose agent failed must not go on: its schedule was deleted, or (Run now aside) it or
/// every schedule was paused. A last run turns its own schedule off, which is no pause.
fn withdrawn(store: &Store, retry: &FallbackRetry) -> Option<&'static str> {
    let Ok(live) = super::get(store, &retry.schedule.id) else {
        return Some("the schedule was deleted");
    };
    if retry.manual {
        return None;
    }
    if !live.enabled && live.kind != "once" && !super::exhausted(&live) {
        return Some("the schedule was paused");
    }
    settings(store).is_ok_and(|settings| settings.paused).then_some("schedules are paused")
}

/// Lets the thread's queue go on after the agent whose failure held it for one of `reasons` gave way.
pub(crate) fn release_queue(app: &tauri::AppHandle, session_id: &str, reasons: &[&str]) {
    if let Some(seq) = crate::message_queue::clear_recovered_hold(session_id, reasons) {
        let _ = app.emit("queue-changed", serde_json::json!({"sessionId": session_id, "held": false, "holdSeq": seq}));
        crate::headless::queue_changed(app, session_id);
    }
}

/// The message for the queue: the failed agent may have acted already, so the note goes with it.
fn queued_text(store: &Store, session_id: &str, retry: &FallbackRetry, failed: &AgentTarget, reason: &str) -> String {
    let current = store
        .session(session_id)
        .map_or_else(|_| failed.clone(), |s| AgentTarget::new(s.provider, s.model, s.reasoning_effort));
    format!("{}\n\n{}", handoff_note(failed, &current, reason), retry.prompt)
}

async fn after_install(mut installing: impl FnMut() -> bool) {
    while installing() {
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }
}

/// Leaves the run in the thread's queue when the thread is not free for the next agent (another
/// turn or a harness console has it, or PandaCode is closing): that is no failure of an agent.
fn queue_retry(app: &tauri::AppHandle, store: &Mutex<Store>, session_id: &str, retry: &FallbackRetry, failed: &AgentTarget, reason: &str) {
    if let Ok(store) = store.lock() {
        let text = queued_text(&store, session_id, retry, failed, reason);
        let (outcome, detail) = match crate::message_queue::add(&store, session_id, &text, &serde_json::json!([])) {
            Ok(_) => ("queued", format!("{} could not finish the run. Queued: the thread was not free for a fallback", failed.label())),
            Err(error) => ("failed", error),
        };
        let detail = super::note_outcome(&store, &retry.schedule, (outcome == "failed").then_some(detail.as_str())).ok().filter(|_| outcome == "failed").unwrap_or(detail);
        let run_schedule = TaskSchedule { session_id: session_id.to_owned(), ..retry.schedule.clone() };
        let _ = super::record_run_with_agent(&store, &run_schedule, crate::storage::now(), outcome, &detail, retry.manual, None);
    }
    let _ = app.emit("queue-changed", serde_json::json!({"sessionId": session_id}));
    release_queue(app, session_id, &["limited", "reset", "failed"]);
    super::changed(app, Some(&retry.schedule.session_id));
}

/// Retries a rate-limited scheduled run on the next configured fallback target(s).
/// Runs outside the run teardown locks (same pattern as `claude_reserve::launch`).
pub(crate) fn launch(
    app: tauri::AppHandle,
    session_id: String,
    mut retry: FallbackRetry,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
    let state = app.state::<crate::AppState>();
    let mut last_error = retry.error.clone();
    let mut failed_target = retry.failed.clone();

    while let Some(next) = retry.remaining.pop_front() {
        after_install(|| crate::agent_updates::ensure_not_installing().is_err()).await;
        let now = crate::storage::now();
        let busy = crate::run_requests::lock_agents(&state.agents).is_ok_and(|agents| agents.contains_key(&session_id));
        {
            let Ok(store) = state.store.lock() else {
                last_error = "Could not lock store to apply fallback.".into();
                break;
            };
            if let Some(reason) = withdrawn(&store, &retry) {
                last_error = reason.into();
                break;
            }
            if busy {
                drop(store);
                return queue_retry(&app, &state.store, &session_id, &retry, &failed_target, &last_error);
            }
            // A target passed over never ran: the note and the history keep naming the one that failed.
            if is_target_currently_limited(&store, &session_id, &next, now) || switch_session(&store, &session_id, &next).is_err() {
                continue;
            }
            let _ = store.message(
                &session_id,
                "system",
                &format!(
                    "Schedule “{}”: {} could not finish the run. Retrying on {}.",
                    retry.schedule.title,
                    failed_target.label(),
                    next.label()
                ),
            );
        }
        let _ = app.emit("sessions-changed", ());
        let handoff = handoff_note(&failed_target, &next, &last_error);
        let text = format!("{handoff}\n\n{}", retry.prompt);
        register_pending(
            &session_id,
            ActiveFallbackRun {
                schedule: retry.schedule.clone(),
                manual: retry.manual,
                prompt: retry.prompt.clone(),
                sent: text.clone(),
                current: next.clone(),
                remaining: retry.remaining.clone(),
                turn_message_id: None,
            },
        );
        let send_res = crate::send_prompt(
            app.clone(),
            state.clone(),
            session_id.clone(),
            text,
            None,
            crate::turn_origin::Origin::Unattended,
        )
        .await;
        match send_res {
            Ok(()) => {
                // The failed turn held the thread's queue; the run goes on, so what waits there may too.
                release_queue(&app, &session_id, &["limited", "reset", "failed"]);
                if let Ok(store) = state.store.lock() {
                    let from_label = failed_target.label();
                    let detail = format!("Fallback to {} after {} failed", next.label(), from_label);
                    let _ = super::note_outcome(&store, &retry.schedule, None);
                    let run_schedule = TaskSchedule {
                        session_id: session_id.clone(),
                        ..retry.schedule.clone()
                    };
                    let _ = super::record_run_with_agent(
                        &store,
                        &run_schedule,
                        now,
                        "started",
                        &detail,
                        retry.manual,
                        Some((&next, Some(&from_label))),
                    );
                }
                super::changed(&app, Some(&retry.schedule.session_id));
                return;
            }
            Err(error) if matches!(error.as_str(), crate::ALREADY_RUNNING_ERROR | crate::CONSOLE_RUNNING_ERROR | crate::SHUTDOWN_ERROR) => {
                clear_pending(&session_id);
                return queue_retry(&app, &state.store, &session_id, &retry, &failed_target, &last_error);
            }
            Err(error) => {
                clear_pending(&session_id);
                last_error = error;
                failed_target = next;
            }
        }
    }

    // Every fallback candidate was tried.
    if let Ok(store) = state.store.lock() {
        let error_detail = format!("Fallback chain exhausted after {}: {last_error}", failed_target.label());
        let detail = super::note_outcome(&store, &retry.schedule, Some(&error_detail)).unwrap_or(error_detail);
        let run_schedule = TaskSchedule {
            session_id: session_id.clone(),
            ..retry.schedule.clone()
        };
        let _ = super::record_run_with_agent(
            &store,
            &run_schedule,
            crate::storage::now(),
            "failed",
            &detail,
            retry.manual,
            Some((&failed_target, Some(&retry.failed.label()))),
        );
    }
    super::changed(&app, Some(&retry.schedule.session_id));
    super::run_finished(&app, &session_id, false);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_fallback_retry_waits_out_an_agent_update() {
        let mut checks = 0;
        after_install(|| {
            checks += 1;
            checks < 3
        })
        .await;
        assert_eq!(checks, 3);
        let source = include_str!("fallback.rs");
        let launch = &source[source.find("let send_res = ").unwrap() - 4000..source.find("let send_res = ").unwrap()];
        assert!(launch.contains("after_install(|| crate::agent_updates::ensure_not_installing().is_err()).await;"));
    }

    fn target(provider: &str) -> AgentTarget {
        AgentTarget::new(provider, "default", None)
    }

    fn pending(session_id: &str, turn: i64, schedule: TaskSchedule) {
        register_pending(session_id, ActiveFallbackRun {
            schedule,
            manual: false,
            prompt: "Check build".into(),
            sent: "Check build".into(),
            current: target("claude"),
            remaining: VecDeque::from([target("codex"), target("antigravity")]),
            turn_message_id: None,
        });
        bind_turn(session_id, turn - 1, "A message of the user");
        bind_turn(session_id, turn, "Check build");
    }

    #[test]
    fn a_provider_that_cannot_serve_the_run_is_down_and_a_failure_of_the_work_is_not() {
        for error in [
            "You've hit your weekly limit · resets Dec 24",
            "API Error: 429 Too Many Requests",
            "Invalid API key · Please run /login",
            "API Error: 529 Overloaded",
            "API Error: Connection error.",
            "API Error: Unable to connect to API (ECONNREFUSED)",
            "Provider CLI is not installed or is not on PATH",
            crate::providers::failure::login_command("codex").map(|_| "Codex is not signed in").unwrap(),
        ] {
            assert!(provider_is_down("claude", error), "{error}");
        }
        for error in ["", "The build failed: 3 tests are red", "Approval denied", "Project folder is unavailable.",
            "API Error: Can't reach the API server \u{2014} check your internet or DNS (ENOTFOUND)"] {
            assert!(!provider_is_down("claude", error), "{error}");
        }
    }

    #[test]
    fn only_a_provider_failure_of_the_tracked_turn_retries_on_the_rest_of_the_chain() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let session = store.create_session(&project, "claude", "default", "ask").unwrap();
        let schedule = super::super::create(&store, &super::super::ScheduleInput {
            session_id: session.id.clone(),
            prompt: "Check build".into(),
            kind: "interval".into(),
            interval_minutes: Some(5),
            ..Default::default()
        }, "user", None, crate::storage::now()).unwrap();
        let sid = session.id.as_str();
        let limit = Some("You've hit your weekly limit");

        pending(sid, 7, schedule.clone());
        assert!(take_retry(sid, 6, false, false, true, limit).is_none(), "another turn");
        let retry = take_retry(sid, 7, false, false, true, limit).unwrap();
        assert_eq!(retry.failed, target("claude"));
        assert_eq!(retry.remaining, [target("codex"), target("antigravity")]);
        assert!(take_retry(sid, 7, false, false, true, limit).is_none(), "taken once");

        for (successful, stopped, limited, error) in [
            (true, false, false, None),
            (false, true, true, limit),
            (false, false, false, Some("The build failed")),
        ] {
            pending(sid, 8, schedule.clone());
            assert!(take_retry(sid, 8, successful, stopped, limited, error).is_none());
            assert!(!ACTIVE_RUNS.lock().unwrap().contains_key(sid), "a finished turn is forgotten");
        }

        pending(sid, 9, schedule.clone());
        let mut retry = take_retry(sid, 9, false, false, true, limit).unwrap();
        let queued = queued_text(&store, sid, &retry, &retry.failed, "limit");
        assert!(queued.contains("never repeat a message") && queued.ends_with("\n\nCheck build"), "{queued}");
        assert_eq!(withdrawn(&store, &retry), None);
        super::super::set_enabled(&store, &schedule.id, false, crate::storage::now()).unwrap();
        assert_eq!(withdrawn(&store, &retry), Some("the schedule was paused"));
        store.db.execute("UPDATE task_schedules SET max_runs=1,run_count=1 WHERE id=?1", [&schedule.id]).unwrap();
        assert_eq!(withdrawn(&store, &retry), None, "its last run turned it off");
        super::super::delete(&store, &schedule.id).unwrap();
        retry.manual = true;
        assert_eq!(withdrawn(&store, &retry), Some("the schedule was deleted"));

        pending(sid, 9, schedule);
        clear_pending(sid);
        assert!(take_retry(sid, 9, false, false, true, limit).is_none(), "a refused message leaves nothing behind");
    }
}
