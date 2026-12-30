//! The clock loop and delivery: due schedules are advanced under the store lock, then
//! their message is queued behind a busy thread or sent as a turn through `send_prompt`.

use super::{advance, changed, due, fallback, local_stamp, message, new_task_title, note_outcome, record_run, record_run_with_agent, select, set_last_task, settings, trigger, AgentTarget, ScheduleRun, TaskSchedule};
use crate::{message_queue, storage::Store, AppState, Result};
use serde_json::json;
use std::collections::HashMap;
#[cfg(test)]
use std::collections::HashSet;
use std::future::Future;
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use tauri::{Emitter, Manager};
use tokio::{sync::{Mutex as AsyncMutex, OwnedMutexGuard, RwLock, RwLockReadGuard}, time::Instant};

/// Barrier shared by task schedules and bot schedules/heartbeats: any in-flight claim holds a
/// shared guard across `advance -> deliver -> restore_unstarted`, and quit takes the exclusive
/// guard after closing admission so it waits for every in-flight claim to settle or restore.
pub(crate) struct ClaimCleanup(RwLock<()>);

impl ClaimCleanup {
    pub(crate) const fn new() -> Self {
        Self(RwLock::const_new(()))
    }

    pub(crate) async fn enter(&self) -> RwLockReadGuard<'_, ()> {
        self.0.read().await
    }

    /// An installer holds the agents lock, which delivery may need. Never wait here.
    pub(crate) fn idle(&self) -> bool {
        self.0.try_write().is_ok()
    }

    pub(crate) async fn wait(&self, deadline: Instant) {
        if tokio::time::timeout_at(deadline, self.0.write()).await.is_err() {
            eprintln!("Timed out waiting for schedule claim cleanup.");
        }
    }
}

// Quit takes this gate after closing admission, so it can see claims before a run is registered.
static CLAIM_CLEANUP: ClaimCleanup = ClaimCleanup::new();

#[cfg(test)]
pub(crate) static GLOBAL_CLAIM_CLEANUP_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) fn claim_cleanup() -> &'static ClaimCleanup {
    &CLAIM_CLEANUP
}

pub(crate) async fn wait_for_claim_cleanup(deadline: Instant) {
    CLAIM_CLEANUP.wait(deadline).await;
}

/// Keeps Run Now from advancing the same schedule until an automatic claim settles or rolls back.
pub(super) async fn lock_schedule(id: &str) -> OwnedMutexGuard<()> {
    type ScheduleLocks = Mutex<HashMap<String, Weak<AsyncMutex<()>>>>;
    static LOCKS: LazyLock<ScheduleLocks> = LazyLock::new(Default::default);
    let lock = {
        let mut locks = LOCKS.lock().unwrap_or_else(|error| error.into_inner());
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(id).and_then(Weak::upgrade) {
            lock
        } else {
            let lock = Arc::new(AsyncMutex::new(()));
            locks.insert(id.to_owned(), Arc::downgrade(&lock));
            lock
        }
    };
    lock.lock_owned().await
}

/// What a schedule's pinned agent (#496) means for this fire: nothing, a switch of the thread's
/// harness and model before its message starts, or a skip because this thread's turns are not
/// this computer's to run.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum AgentPlan {
    Keep,
    /// No pinned agent, and the turn runs on a team's lead, another computer or a cloud machine:
    /// the message goes as it is, with no fallback, because this app does not pick that agent.
    Elsewhere,
    Switch { provider: String, model: String, effort: Option<String> },
    Skip(&'static str),
}

pub(crate) const AGENT_TEAM_SKIP: &str = "Skipped: this schedule picks an agent, and its thread leads a team, whose turns run on the team's own lead. Clear the schedule's agent to send to the team.";
pub(crate) const AGENT_REMOTE_SKIP: &str = "Skipped: this schedule picks an agent, and its thread runs on another computer, which has its own agents. Clear the schedule's agent to send there.";
pub(crate) const AGENT_CLOUD_SKIP: &str = "Skipped: this schedule picks an agent, and its thread runs on a cloud machine, which has its own agents. Clear the schedule's agent to send there.";
/// A pinned schedule that fires while its thread is busy queues as a schedule without a pin does;
/// the queue delivers on the thread's current agent, so say so rather than pretend.
pub(crate) const AGENT_QUEUED: &str = "Queued behind the running turn; it runs on the thread's current agent, and the schedule's agent applies from its next run";

/// The switch a schedule asks for, refused on a thread another computer or a team owns.
pub(super) fn agent_plan(schedule: &TaskSchedule, target: crate::SendTarget, cloud: bool) -> AgentPlan {
    let (Some(provider), Some(model)) = (schedule.agent_provider.as_deref(), schedule.agent_model.as_deref()) else {
        return if matches!(target, crate::SendTarget::Local) && !cloud { AgentPlan::Keep } else { AgentPlan::Elsewhere };
    };
    match target {
        crate::SendTarget::Local if !cloud => AgentPlan::Switch {
            provider: provider.to_owned(),
            model: model.to_owned(),
            effort: schedule.agent_effort.clone(),
        },
        crate::SendTarget::Local => AgentPlan::Skip(AGENT_CLOUD_SKIP),
        crate::SendTarget::Team => AgentPlan::Skip(AGENT_TEAM_SKIP),
        crate::SendTarget::Mirror => AgentPlan::Skip(AGENT_REMOTE_SKIP),
    }
}

fn delivery_agent_plan(store: &Store, schedule: &TaskSchedule) -> Result<AgentPlan> {
    let target = crate::send_target(store, &schedule.session_id)?;
    let cloud = crate::cloud_agents::load(store, &schedule.session_id)?.is_some();
    Ok(agent_plan(schedule, target, cloud))
}

fn started(agent: Option<&str>) -> (&'static str, String) {
    ("started", agent.map(|agent| format!("Started a turn on {agent}")).unwrap_or_else(|| "Started a turn".to_owned()))
}

/// A team thread is busy while its architect or any worker is running.
fn team_busy(store: &Store, session_id: &str) -> Result<bool> {
    Ok(crate::architect::load(store, session_id)?.is_some_and(|team| matches!(team.status.as_str(), "running" | "waiting") || team.workers.iter().any(|worker| worker.status == "running")))
}

/// An open harness console with no agent run: nothing can send to it, the window's queue
/// included, so its schedules wait (still due, not advanced) until the console closes.
pub(super) fn console_only(state: &AppState, session_id: &str) -> bool {
    let running = crate::run_requests::lock_agents(&state.agents).map(|agents| agents.contains_key(session_id)).unwrap_or(true);
    !running && crate::terminal::harness_running(&state.terminals, session_id).unwrap_or(false)
}

/// Pre- and post-claim snapshots of a due schedule, so an occurrence that could not be started
/// or durably queued due to shutdown, an update or console ownership can be restored without clobbering
/// concurrent user edits.
struct ClaimedSchedule {
    before: TaskSchedule,
    after: TaskSchedule,
}

#[derive(Clone, Copy, Default)]
struct ClaimEdits {
    timing_changed: bool,
    enabled: Option<bool>,
}

// Registration, edits, and rollback share the store lock. Keep only in-flight claims here.
fn claim_edits() -> std::sync::MutexGuard<'static, HashMap<String, ClaimEdits>> {
    static EDITS: LazyLock<Mutex<HashMap<String, ClaimEdits>>> = LazyLock::new(Default::default);
    EDITS.lock().unwrap_or_else(|error| error.into_inner())
}

impl Drop for ClaimedSchedule {
    fn drop(&mut self) {
        claim_edits().remove(&self.before.id);
    }
}

pub(super) fn note_timing_edit(id: &str) {
    if let Some(edits) = claim_edits().get_mut(id) {
        edits.timing_changed = true;
    }
}

pub(super) fn note_enabled_edit(id: &str, enabled: bool) {
    if let Some(edits) = claim_edits().get_mut(id) {
        edits.enabled = Some(enabled);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DeliverStatus {
    /// Started, durably queued, skipped, or failed for a real non-deferral error.
    Settled,
    /// Refused before starting/queueing due to shutdown, an update or console ownership; restore claim.
    Deferred,
}

/// Advances the checked schedule if it is still due for the same thread, capturing both
/// pre-claim and post-claim state.
fn claim_checked_due(store: &Store, now: i64, &(id, session_id): &(&str, &str)) -> Result<Option<ClaimedSchedule>> {
    if settings(store)?.paused {
        return Ok(None);
    }
    let Some(before) = select(store,
        "t.id=?1 AND t.session_id=?2 AND t.enabled=1 AND t.next_run_at<=?3 AND (t.max_runs IS NULL OR t.run_count<t.max_runs)",
        rusqlite::params![id, session_id, now],
    )?.pop() else {
        return Ok(None);
    };
    let after = advance(store, &before, now, false)?;
    claim_edits().insert(before.id.clone(), ClaimEdits::default());
    Ok(Some(ClaimedSchedule { before, after }))
}

/// Restores the pre-claim state if unchanged. If the row still identifies this claim
/// after a concurrent edit, undo the run and restore its due time only if untouched.
fn restore_unstarted(store: &Store, claimed: &ClaimedSchedule) -> Result<bool> {
    let ClaimedSchedule { before, after } = claimed;
    let edits = claim_edits().get(&before.id).copied().unwrap_or_default();
    let timing_unchanged = !edits.timing_changed && edits.enabled != Some(true);
    // The automatic claim clears the stored trigger result and carries it in the delivery snapshot.
    let changed = store.db.execute(
        "UPDATE task_schedules
         SET run_count=MAX(0, run_count - 1), last_run_at=?2, next_run_at=?3, enabled=?4, trigger_ok=?5, updated_at=?6
         WHERE id=?1 AND run_count=?7 AND last_run_at IS ?8 AND next_run_at IS ?9 AND enabled=?10 AND updated_at=?11 AND trigger_ok IS NULL AND ?12",
        rusqlite::params![
            before.id,
            before.last_run_at,
            before.next_run_at,
            before.enabled,
            before.trigger_ok,
            before.updated_at,
            after.run_count,
            after.last_run_at,
            after.next_run_at,
            after.enabled,
            after.updated_at,
            !edits.timing_changed && edits.enabled.is_none(),
        ],
    ).map_err(|e| e.to_string())?;
    if changed > 0 {
        return Ok(true);
    }

    let reenable = !after.enabled && super::exhausted(after) && edits.enabled.is_none();
    store.db.execute(
        "UPDATE task_schedules
         SET run_count=MAX(0, run_count - 1), last_run_at=?2,
             next_run_at=CASE WHEN ?3 AND next_run_at IS ?4 AND trigger_ok IS NULL THEN ?5 ELSE next_run_at END,
             trigger_ok=CASE WHEN ?3 AND next_run_at IS ?4 AND trigger_ok IS NULL THEN ?6 ELSE trigger_ok END,
             enabled=CASE WHEN ?7 AND (max_runs IS NULL OR run_count - 1 < max_runs) THEN 1 ELSE enabled END
         WHERE id=?1 AND run_count=?8 AND last_run_at IS ?9",
        rusqlite::params![
            before.id,
            before.last_run_at,
            timing_unchanged,
            after.next_run_at,
            before.next_run_at,
            before.trigger_ok,
            reenable,
            after.run_count,
            after.last_run_at,
        ],
    ).map(|changed| changed > 0).map_err(|e| e.to_string())
}

fn is_deferred_admission_error(error: &str) -> bool {
    crate::deferred_run_error(error)
}

#[cfg(test)]
fn take_checked_due(store: &Store, now: i64, target: &(&str, &str)) -> Result<Option<TaskSchedule>> {
    Ok(claim_checked_due(store, now, target)?.map(|claimed| claimed.after.clone()))
}

#[cfg(test)]
pub(super) fn take_due(store: &Store, now: i64, held: &HashSet<String>) -> Result<Vec<TaskSchedule>> {
    Ok(due(store, now)?.iter()
        .filter(|schedule| schedule.new_task || !held.contains(&schedule.session_id))
        .filter_map(|schedule| take_checked_due(store, now, &(schedule.id.as_str(), schedule.session_id.as_str())).ok().flatten())
        .collect())
}

/// Sends an advanced schedule's message: queued behind a running turn or team, or started as a turn.
pub(crate) async fn deliver(app: &tauri::AppHandle, schedule: &TaskSchedule, manual: bool) -> Result<ScheduleRun> {
    deliver_inner(app, schedule, manual)
        .await?
        .ok_or_else(|| String::from(crate::SHUTDOWN_ERROR))
}

/// Returns `Ok(None)` only for automatic runs (`manual == false`) when delivery could not start or
/// durably queue because of shutdown, an update or a harness console.
async fn deliver_inner(app: &tauri::AppHandle, schedule: &TaskSchedule, manual: bool) -> Result<Option<ScheduleRun>> {
    let state = app.state::<AppState>();
    if !manual && (state.shutdown.load(Ordering::SeqCst) != 0 || (!schedule.new_task && console_only(&state, &schedule.session_id))) {
        return Ok(None);
    }
    let now = crate::storage::now();
    // Read before the store lock: the remote state is never locked while the store is.
    // (A manual run was checked by whoever ran it.)
    let remote_full_access = manual || crate::remote::full_access_for_remote_tasks(app);
    if schedule.new_task {
        return start_new_task(app, schedule, manual, now, remote_full_access).await;
    }
    let (team, plan, provider, completed) = {
        let store = crate::run_requests::lock_store(&state.store)?;
        if !manual && state.shutdown.load(Ordering::SeqCst) != 0 {
            return Ok(None);
        }
        let session = store.session(&schedule.session_id).map_err(|_| String::from("The thread was deleted."))?;
        if session.archived {
            let run = record_run(&store, schedule, now, "skipped", "Thread is archived", manual)?;
            drop(store);
            changed(app, Some(&schedule.session_id));
            return Ok(Some(run));
        }
        // Saved from a remote device: its team gate holds when it fires too, not only at save.
        if let Some(reason) = super::remote_team_gate(&store, schedule, remote_full_access)? {
            let run = record_run(&store, schedule, now, "skipped", reason, manual)?;
            drop(store);
            changed(app, Some(&schedule.session_id));
            return Ok(Some(run));
        }
        // A schedule pinned to an agent cannot switch a thread a team, another computer or a
        // cloud machine runs: those own their harness, so say why instead of sending anyway.
        let plan = delivery_agent_plan(&store, schedule)?;
        if let AgentPlan::Skip(reason) = plan {
            let run = record_run(&store, schedule, now, "skipped", reason, manual)?;
            drop(store);
            changed(app, Some(&schedule.session_id));
            return Ok(Some(run));
        }
        (team_busy(&store, &schedule.session_id)?, plan, session.provider, session.task_stage == "completed")
    };
    let run = deliver_message(
        &state,
        schedule,
        manual,
        now,
        team,
        plan,
        |text| crate::send_prompt(app.clone(), state.clone(), schedule.session_id.clone(), text, None, crate::turn_origin::Origin::Unattended),
        || {
            let _ = app.emit("queue-changed", json!({"sessionId": schedule.session_id}));
        },
    )
    .await?;
    if completed && run.as_ref().is_none_or(|run| run.outcome != "queued") {
        let _ = app.emit("sessions-changed", ());
    }
    // A usage limit held the queue for the agent that hit it; the thread now runs on another one.
    if run.as_ref().is_some_and(|run| run.outcome == "started")
        && crate::run_requests::lock_store(&state.store).is_ok_and(|store| store.session(&schedule.session_id).is_ok_and(|session| session.provider != provider))
    {
        let _ = app.emit("sessions-changed", ());
        fallback::release_queue(app, &schedule.session_id, &["limited", "reset"]);
    }
    if run.is_some() {
        changed(app, Some(&schedule.session_id));
    }
    Ok(run)
}

fn queue_behind_running(
    state: &AppState,
    session_id: &str,
    text: &str,
    manual: bool,
    on_queued: impl FnOnce(),
) -> Result<Option<()>> {
    {
        let store = state.store.lock().map_err(|e| e.to_string())?;
        if !manual && state.shutdown.load(Ordering::SeqCst) != 0 {
            return Ok(None);
        }
        message_queue::add(&store, session_id, text, &json!([]))?;
    }
    on_queued();
    Ok(Some(()))
}

#[allow(clippy::too_many_arguments)]
async fn deliver_message<F: Future<Output = Result<()>>>(
    state: &AppState,
    schedule: &TaskSchedule,
    manual: bool,
    now: i64,
    team: bool,
    plan: AgentPlan,
    mut send: impl FnMut(String) -> F,
    on_queued: impl FnOnce(),
) -> Result<Option<ScheduleRun>> {
    let base_prompt = message(schedule, manual, now);
    let busy = team || crate::run_requests::lock_agents(&state.agents).map_err(|e| e.to_string())?.contains_key(&schedule.session_id);
    // A busy thread keeps its current harness: the running turn owns it until it ends, so the
    // queued message cannot be switched (the detail says so).
    let (primary, mut remaining, switched_pin, initial_skip_reason, initial_failed) = {
        let store = state.store.lock().map_err(|e| e.to_string())?;
        let chain = fallback::resolve_chain(&store, schedule);
        let session = store.session(&schedule.session_id).ok();
        let primary = match &plan {
            AgentPlan::Switch { provider, model, effort } => AgentTarget::new(provider, model, effort.clone()),
            _ => session
                .as_ref()
                .map(|s| AgentTarget::new(&s.provider, &s.model, s.reasoning_effort.clone()))
                .unwrap_or_else(|| AgentTarget::new("", "", None)),
        };
        let remaining = if !primary.provider.is_empty() && !busy && matches!(plan, AgentPlan::Keep | AgentPlan::Switch { .. }) {
            fallback::remaining_after(&primary, &chain)
        } else {
            Default::default()
        };
        let mut active = primary.clone();
        let mut switched_pin = false;
        let mut initial_skip_reason: Option<String> = None;
        let mut initial_failed: Option<AgentTarget> = None;
        let mut remaining_after_pre = remaining;
        if !busy {
            store.reopen_completed_task(&schedule.session_id)?;
            // If primary is already rate-limited and we have fallbacks, jump straight to the next ready target.
            if !remaining_after_pre.is_empty() && fallback::is_target_currently_limited(&store, &schedule.session_id, &active, now) {
                initial_failed = Some(primary.clone());
                initial_skip_reason = Some(format!("{} is already rate-limited", active.label()));
                let mut picked = false;
                while let Some(candidate) = remaining_after_pre.pop_front() {
                    if fallback::is_target_currently_limited(&store, &schedule.session_id, &candidate, now) {
                        initial_skip_reason = Some(format!("{} is already rate-limited", candidate.label()));
                        active = candidate;
                        continue;
                    }
                    if let Err(err) = fallback::switch_session(&store, &schedule.session_id, &candidate) {
                        initial_skip_reason = Some(format!("Could not switch to {}: {err}", candidate.label()));
                        active = candidate;
                        continue;
                    }
                    let _ = store.message(
                        &schedule.session_id,
                        "system",
                        &format!(
                            "Schedule “{}”: {} is rate-limited. Running on {} instead.",
                            schedule.title,
                            primary.label(),
                            candidate.label()
                        ),
                    );
                    active = candidate;
                    switched_pin = true;
                    picked = true;
                    break;
                }
                if !picked {
                    let detail = note_outcome(
                        &store,
                        schedule,
                        Some(&format!("All providers in fallback chain are rate-limited (last: {})", active.label())),
                    )?;
                    let run = record_run_with_agent(&store, schedule, now, "failed", &detail, manual, Some((&active, Some(&primary.label()))))?;
                    return Ok(Some(run));
                }
            } else if let AgentPlan::Switch { provider, model, effort } = &plan {
                let target = AgentTarget::new(provider, model, effort.clone());
                match fallback::switch_session(&store, &schedule.session_id, &target) {
                    Ok(()) => {
                        active = target;
                        switched_pin = true;
                    }
                    Err(error) => {
                        let detail = format!("Skipped: could not switch this thread to {}: {error}", target.label());
                        let run = record_run(&store, schedule, now, "skipped", &detail, manual)?;
                        return Ok(Some(run));
                    }
                }
            }
        }
        (active, remaining_after_pre, switched_pin, initial_skip_reason, initial_failed)
    };

    if busy {
        let queued_res = queue_behind_running(state, &schedule.session_id, &base_prompt, manual, on_queued);
        let run = {
            let store = state.store.lock().map_err(|e| e.to_string())?;
            match queued_res {
                Ok(Some(())) => {
                    let detail = if matches!(plan, AgentPlan::Switch { .. }) {
                        AGENT_QUEUED.to_owned()
                    } else {
                        "Queued behind the running turn".to_owned()
                    };
                    note_outcome(&store, schedule, None)?;
                    record_run(&store, schedule, now, "queued", &detail, manual)?
                }
                Ok(None) => return Ok(None),
                Err(error) => {
                    let detail = note_outcome(&store, schedule, Some(&error))?;
                    record_run(&store, schedule, now, "failed", &detail, manual)?
                }
            }
        };
        return Ok(Some(run));
    }

    let mut current = primary;
    let mut fallback_from: Option<AgentTarget> = initial_failed;
    let mut handoff_reason = initial_skip_reason;
    let mut on_queued = Some(on_queued);

    let (result, used_target, used_from) = loop {
        if !manual && (state.shutdown.load(Ordering::SeqCst) != 0 || console_only(state, &schedule.session_id)) {
            fallback::clear_pending(&schedule.session_id);
            return Ok(None);
        }
        let outbound = match (&fallback_from, &handoff_reason) {
            (Some(from), Some(reason)) => {
                let note = fallback::handoff_note(from, &current, reason);
                format!("{note}\n\n{base_prompt}")
            }
            _ => base_prompt.clone(),
        };
        if !remaining.is_empty() {
            fallback::register_pending(
                &schedule.session_id,
                fallback::ActiveFallbackRun {
                    schedule: schedule.clone(),
                    manual,
                    prompt: base_prompt.clone(),
                    sent: outbound.clone(),
                    current: current.clone(),
                    remaining: remaining.clone(),
                    turn_message_id: None,
                },
            );
        }
        match send(outbound).await {
            Ok(()) => {
                let agent_note = if let Some(from) = fallback_from.as_ref() {
                    Some(format!("{} (fallback from {})", current.label(), from.label()))
                } else if switched_pin {
                    Some(current.label())
                } else {
                    None
                };
                break (Ok(started(agent_note.as_deref())), current, fallback_from.map(|t| t.label()));
            }
            Err(error) if !manual && is_deferred_admission_error(&error) => {
                fallback::clear_pending(&schedule.session_id);
                return Ok(None);
            }
            Err(error) if error == crate::ALREADY_RUNNING_ERROR => {
                fallback::clear_pending(&schedule.session_id);
                let queued_res = queue_behind_running(
                    state,
                    &schedule.session_id,
                    &base_prompt,
                    manual,
                    on_queued.take().unwrap_or_else(|| unreachable!("queue_behind_running called once")),
                );
                let outcome = match queued_res {
                    Ok(Some(())) => Ok(("queued", if matches!(plan, AgentPlan::Switch { .. }) { AGENT_QUEUED.to_owned() } else { "Queued behind the running turn".to_owned() })),
                    Ok(None) => return Ok(None),
                    Err(err) => Err(err),
                };
                break (outcome, current, fallback_from.map(|t| t.label()));
            }
            Err(error) => {
                fallback::clear_pending(&schedule.session_id);
                if fallback::provider_is_down(&current.provider, &error) {
                    let mut switched_next = None;
                    if let Ok(store) = state.store.lock() {
                        while let Some(next) = remaining.pop_front() {
                            if fallback::is_target_currently_limited(&store, &schedule.session_id, &next, now) {
                                continue;
                            }
                            if fallback::switch_session(&store, &schedule.session_id, &next).is_ok() {
                                let _ = store.message(
                                    &schedule.session_id,
                                    "system",
                                    &format!(
                                        "Schedule “{}”: {} could not finish the run. Retrying on {}.",
                                        schedule.title,
                                        current.label(),
                                        next.label()
                                    ),
                                );
                                switched_next = Some(next);
                                break;
                            }
                        }
                    }
                    if let Some(next) = switched_next {
                        fallback_from = Some(current);
                        handoff_reason = Some(error);
                        current = next;
                        continue;
                    }
                }
                break (Err(error), current, fallback_from.map(|t| t.label()));
            }
        }
    };

    let run = {
        let store = state.store.lock().map_err(|e| e.to_string())?;
        let logged_agent = (!used_target.provider.is_empty()).then_some((&used_target, used_from.as_deref()));
        match result {
            Ok((outcome, detail)) => {
                note_outcome(&store, schedule, None)?;
                record_run_with_agent(&store, schedule, now, outcome, &detail, manual, logged_agent)?
            }
            Err(error) => {
                let detail = note_outcome(&store, schedule, Some(&error))?;
                record_run_with_agent(&store, schedule, now, "failed", &detail, manual, logged_agent)?
            }
        }
    };
    Ok(Some(run))
}

/// Creates the task a new-task run starts, in the template's project with its mode and the selected or inherited agent, and remembers it as the schedule's `last_task_id`.
pub(super) fn create_run_task(store: &Store, schedule: &TaskSchedule, now: i64) -> Result<String> {
    let template = store.session(&schedule.session_id).map_err(|_| String::from("The thread was deleted."))?;
    let title = new_task_title(&schedule.title, &local_stamp(now));
    let (provider, model, effort) = match (schedule.agent_provider.as_deref(), schedule.agent_model.as_deref()) {
        (Some(p), Some(m)) => (p, m, schedule.agent_effort.as_deref()),
        _ => (template.provider.as_str(), template.model.as_str(), template.reasoning_effort.as_deref()),
    };
    let task = store.create_board_task(&template.project_id, provider, model, &template.mode, &title, &schedule.prompt)?;
    if let Some(effort) = effort.filter(|value| !value.trim().is_empty()) {
        store.configure_with_effort(&task.id, provider, model, None, Some(effort))?;
    }
    set_last_task(store, &schedule.id, &task.id)?;
    Ok(task.id)
}

/// Starts a new task in the template thread's project for a `new_task` schedule, with the
/// template's mode and the selected or inherited agent, and records the run against the new task. The template
/// itself is never messaged, so it may be archived or busy.
async fn start_new_task(app: &tauri::AppHandle, schedule: &TaskSchedule, manual: bool, now: i64, remote_full_access: bool) -> Result<Option<ScheduleRun>> {
    let state = app.state::<AppState>();
    let created = {
        let store = crate::run_requests::lock_store(&state.store)?;
        // Quitting before the task exists: hand the claim back, as deliver_message does.
        if !manual && state.shutdown.load(Ordering::SeqCst) != 0 {
            return Ok(None);
        }
        if let Some(reason) = super::remote_team_gate(&store, schedule, remote_full_access)? {
            let run = record_run(&store, schedule, now, "skipped", reason, manual)?;
            drop(store);
            changed(app, Some(&schedule.session_id));
            return Ok(Some(run));
        }
        if !manual && crate::agent_updates::ensure_not_installing().is_err() {
            return Ok(None);
        }
        let task_id = create_run_task(&store, schedule, now)?;
        let task = store.session(&task_id)?;
        let primary = AgentTarget::new(&task.provider, &task.model, task.reasoning_effort.clone());
        let chain = fallback::resolve_chain(&store, schedule);
        let remaining = fallback::remaining_after(&primary, &chain);
        Ok::<_, String>((task_id, primary, remaining))
    };
    let (task_id, mut current, mut remaining) = match created {
        Ok(tuple) => tuple,
        Err(error) => {
            let store = state.store.lock().map_err(|e| e.to_string())?;
            let detail = note_outcome(&store, schedule, Some(&error))?;
            let run = record_run(&store, schedule, now, "failed", &detail, manual)?;
            drop(store);
            changed(app, Some(&schedule.session_id));
            return Ok(Some(run));
        }
    };
    let _ = app.emit("sessions-changed", ());
    let base_prompt = message(schedule, manual, now);
    let mut fallback_from: Option<AgentTarget> = None;
    let mut handoff_reason: Option<String> = None;
    let result = loop {
        let outbound = match (&fallback_from, &handoff_reason) {
            (Some(from), Some(reason)) => {
                let note = fallback::handoff_note(from, &current, reason);
                format!("{note}\n\n{base_prompt}")
            }
            _ => base_prompt.clone(),
        };
        if !remaining.is_empty() {
            fallback::register_pending(
                &task_id,
                fallback::ActiveFallbackRun {
                    schedule: schedule.clone(),
                    manual,
                    prompt: base_prompt.clone(),
                    sent: outbound.clone(),
                    current: current.clone(),
                    remaining: remaining.clone(),
                    turn_message_id: None,
                },
            );
        }
        match crate::send_prompt(app.clone(), state.clone(), task_id.clone(), outbound, None, crate::turn_origin::Origin::Unattended).await {
            Ok(()) => break Ok(task_id.clone()),
            Err(error) => {
                fallback::clear_pending(&task_id);
                if fallback::provider_is_down(&current.provider, &error) {
                    let mut next_target = None;
                    if let Ok(store) = state.store.lock() {
                        while let Some(next) = remaining.pop_front() {
                            if fallback::switch_session(&store, &task_id, &next).is_ok() {
                                next_target = Some(next);
                                break;
                            }
                        }
                    }
                    if let Some(next) = next_target {
                        fallback_from = Some(current);
                        handoff_reason = Some(error);
                        current = next;
                        continue;
                    }
                }
                break Err(error);
            }
        }
    };
    let run = {
        let store = state.store.lock().map_err(|e| e.to_string())?;
        let from_label = fallback_from.as_ref().map(AgentTarget::label);
        let logged_agent = (!current.provider.is_empty()).then_some((&current, from_label.as_deref()));
        match result {
            Ok(task_id) => {
                let detail = match from_label.as_deref() {
                    Some(from) => format!("Started a new task on {} (fallback from {from})", current.label()),
                    None => "Started a new task".to_owned(),
                };
                note_outcome(&store, schedule, None)?;
                record_run_with_agent(&store, &TaskSchedule { session_id: task_id, ..schedule.clone() }, now, "started", &detail, manual, logged_agent)?
            }
            Err(error) => {
                let detail = note_outcome(&store, schedule, Some(&error))?;
                record_run_with_agent(&store, schedule, now, "failed", &detail, manual, logged_agent)?
            }
        }
    };
    changed(app, Some(&schedule.session_id));
    Ok(Some(run))
}

pub(super) async fn tick(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    if state.shutdown.load(Ordering::SeqCst) != 0 {
        return;
    }
    tick_with(
        &state,
        &CLAIM_CLEANUP,
        crate::storage::now(),
        |session_id| console_only(&state, session_id),
        |schedule| async move {
            match deliver_inner(app, &schedule, false).await {
                Ok(Some(_)) => DeliverStatus::Settled,
                Ok(None) => DeliverStatus::Deferred,
                Err(error) => {
                    eprintln!("Schedule {} could not run: {error}", schedule.id);
                    DeliverStatus::Settled
                }
            }
        },
    )
    .await;
}

async fn tick_with<F: Future<Output = DeliverStatus>>(
    state: &AppState,
    claim_cleanup: &ClaimCleanup,
    now: i64,
    console_held: impl Fn(&str) -> bool,
    mut deliver: impl FnMut(TaskSchedule) -> F,
) {
    if state.shutdown.load(Ordering::SeqCst) != 0 {
        return;
    }
    // Read the due threads first: the agents map is never locked while the store is.
    let candidates: Vec<_> = match state.store.lock() {
        Ok(store) => due(&store, now).unwrap_or_default().into_iter()
            .map(|schedule| (schedule.id, schedule.session_id, schedule.new_task))
            .collect(),
        Err(_) => return,
    };
    for (id, session_id, new_task) in candidates {
        if state.shutdown.load(Ordering::SeqCst) != 0 {
            return;
        }
        let _schedule = lock_schedule(&id).await;
        // Re-check console ownership right before claiming this item, not once for the whole batch.
        // A new-task run sends nothing to its thread, so a console there never holds it.
        if !new_task && console_held(&session_id) {
            continue;
        }
        let _claim_cleanup = claim_cleanup.enter().await;
        if crate::app_updates::installing() {
            return;
        }
        let claimed = {
            let Ok(store) = state.store.lock() else { return };
            if state.shutdown.load(Ordering::SeqCst) != 0 {
                return;
            }
            let single = (id.as_str(), session_id.as_str());
            claim_checked_due(&store, now, &single).ok().flatten()
        };
        if let Some(claimed) = claimed {
            if deliver(claimed.after.clone()).await == DeliverStatus::Deferred {
                if let Ok(store) = state.store.lock() {
                    let _ = restore_unstarted(&store, &claimed);
                }
            }
        }
    }
}

/// Called when any thread's run ends (local or mirror): marks the `after` schedules watching it due.
pub(crate) fn run_finished(app: &tauri::AppHandle, session_id: &str, successful: bool) {
    let marked = {
        let state = app.state::<AppState>();
        let Ok(store) = state.store.lock() else { return };
        trigger(&store, session_id, successful, crate::storage::now()).unwrap_or_default()
    };
    if marked > 0 {
        changed(app, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedules::{claim_manual, create, delete, get, set_enabled, update, update_marked, ScheduleInput, AFTER_GAP};

    fn triggered_after(store: &Store, project: &str, now: i64, max_runs: i64) -> TaskSchedule {
        let target = store.create_session(project, "codex", "default", "ask").unwrap();
        let watched = store.create_session(project, "codex", "default", "ask").unwrap();
        let schedule = create(store, &ScheduleInput {
            session_id: target.id,
            prompt: "Check build".into(),
            kind: "after".into(),
            watch_session_id: Some(watched.id.clone()),
            max_runs: Some(max_runs),
            ..Default::default()
        }, "user", None, now).unwrap();
        assert_eq!(trigger(store, &watched.id, true, now).unwrap(), 1);
        get(store, &schedule.id).unwrap()
    }

    fn after_edit(schedule: &TaskSchedule, watch_session_id: Option<String>) -> ScheduleInput {
        ScheduleInput {
            session_id: schedule.session_id.clone(),
            prompt: "Edited prompt".into(),
            kind: "after".into(),
            watch_session_id,
            max_runs: Some(3),
            ..Default::default()
        }
    }

    #[test]
    fn deferred_after_claim_discards_trigger_when_watch_changes() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let now = crate::storage::now();
        let schedule = triggered_after(&store, &project, now, 3);
        let first = take_checked_due(&store, now, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        let due_at = now + AFTER_GAP;
        trigger(&store, schedule.watch_session_id.as_deref().unwrap(), true, due_at).unwrap();
        let claimed = claim_checked_due(&store, due_at, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        let watched = store.create_session(&project, "codex", "default", "ask").unwrap();
        update_marked(&store, &schedule.id, &after_edit(&schedule, Some(watched.id.clone())), true, due_at).unwrap();

        assert!(restore_unstarted(&store, &claimed).unwrap());
        let restored = get(&store, &schedule.id).unwrap();
        assert_eq!(restored.watch_session_id, Some(watched.id));
        assert_eq!(restored.run_count, first.run_count);
        assert_eq!(restored.last_run_at, first.last_run_at);
        assert_eq!((restored.next_run_at, restored.trigger_ok), (None, None));
    }

    #[test]
    fn deferred_after_claim_discards_trigger_when_watch_changes_and_changes_back() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let now = crate::storage::now();
        let schedule = triggered_after(&store, &project, now, 3);
        let claimed = claim_checked_due(&store, now, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        let watched = store.create_session(&project, "codex", "default", "ask").unwrap();
        update(&store, &schedule.id, &after_edit(&schedule, Some(watched.id)), now).unwrap();
        update(&store, &schedule.id, &after_edit(&schedule, schedule.watch_session_id.clone()), now).unwrap();

        assert!(restore_unstarted(&store, &claimed).unwrap());
        let restored = get(&store, &schedule.id).unwrap();
        assert_eq!(restored.watch_session_id, schedule.watch_session_id);
        assert_eq!((restored.next_run_at, restored.trigger_ok), (None, None));
    }

    #[test]
    fn deferred_after_final_run_restores_enabled_after_an_edit() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let now = crate::storage::now();
        let schedule = triggered_after(&store, &project, now, 1);
        let claimed = claim_checked_due(&store, now, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        assert_eq!((claimed.after.run_count, claimed.after.enabled), (1, false));
        let input = after_edit(&schedule, schedule.watch_session_id.clone());
        let edited = update(&store, &schedule.id, &input, now).unwrap();

        assert!(restore_unstarted(&store, &claimed).unwrap());
        let restored = get(&store, &schedule.id).unwrap();
        assert_eq!((restored.run_count, restored.enabled, restored.last_run_at), (0, true, None));
        assert_eq!((restored.next_run_at, restored.trigger_ok), (schedule.next_run_at, schedule.trigger_ok));
        assert_eq!(restored.prompt, input.prompt);
        assert_eq!(restored.max_runs, input.max_runs);
        assert_eq!(restored.updated_at, edited.updated_at);
    }

    #[test]
    fn deferred_after_claim_preserves_explicit_disable_across_edits() {
        for max_runs in [1, 2] {
            for edit_first in [false, true] {
                let (state, project) = crate::concurrent_task_tests::test_state();
                let store = state.store.lock().unwrap();
                let now = crate::storage::now();
                let schedule = triggered_after(&store, &project, now, max_runs);
                let claimed = claim_checked_due(&store, now, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
                assert_eq!((claimed.after.run_count, claimed.after.enabled), (1, max_runs > 1));
                let input = after_edit(&schedule, schedule.watch_session_id.clone());
                if edit_first {
                    update(&store, &schedule.id, &input, now).unwrap();
                    set_enabled(&store, &schedule.id, false, now).unwrap();
                } else {
                    set_enabled(&store, &schedule.id, false, now).unwrap();
                    update(&store, &schedule.id, &input, now).unwrap();
                }

                assert!(restore_unstarted(&store, &claimed).unwrap());
                let restored = get(&store, &schedule.id).unwrap();
                assert_eq!((restored.run_count, restored.enabled, restored.last_run_at), (0, false, None));
                assert_eq!(restored.prompt, input.prompt);
                assert_eq!(restored.next_run_at, schedule.next_run_at);
            }
        }
    }

    #[test]
    fn deferred_after_claim_preserves_rearming_after_an_explicit_enable() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let now = crate::storage::now();
        let schedule = triggered_after(&store, &project, now, 1);
        let claimed = claim_checked_due(&store, now, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        let input = after_edit(&schedule, schedule.watch_session_id.clone());
        update(&store, &schedule.id, &input, now).unwrap();
        let enabled = set_enabled(&store, &schedule.id, true, now).unwrap();

        assert!(restore_unstarted(&store, &claimed).unwrap());
        let restored = get(&store, &schedule.id).unwrap();
        assert_eq!((restored.run_count, restored.enabled, restored.last_run_at), (0, true, None));
        assert_eq!((restored.next_run_at, restored.trigger_ok), (None, None));
        assert_eq!(restored.updated_at, enabled.updated_at);
    }

    #[tokio::test]
    async fn deferred_after_claim_preserves_newer_watched_thread_trigger() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let schedule = triggered_after(&state.store.lock().unwrap(), &project, now, 2);
        let watch = schedule.watch_session_id.as_deref().unwrap();
        let retriggered_at = now + 1;

        tick_with(&state, &ClaimCleanup::new(), now, |_| false, |claimed| {
            let store = state.store.lock().unwrap();
            assert_eq!(claimed.id, schedule.id);
            let mid = get(&store, &schedule.id).unwrap();
            assert_eq!((mid.run_count, mid.enabled, mid.next_run_at), (1, true, None));
            assert_eq!(trigger(&store, watch, false, retriggered_at).unwrap(), 1);
            let pending = get(&store, &schedule.id).unwrap();
            assert_eq!((pending.next_run_at, pending.updated_at), (Some(now + AFTER_GAP), retriggered_at));
            std::future::ready(DeliverStatus::Deferred)
        }).await;

        let store = state.store.lock().unwrap();
        let restored = get(&store, &schedule.id).unwrap();
        assert_eq!((restored.run_count, restored.enabled, restored.last_run_at), (0, true, None));
        assert_eq!(
            (restored.next_run_at, restored.trigger_ok, restored.updated_at),
            (Some(now + AFTER_GAP), Some(false), retriggered_at),
        );
    }

    #[tokio::test]
    async fn deferred_after_claim_and_concurrent_run_now_use_only_one_run() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let schedule = triggered_after(&state.store.lock().unwrap(), &project, now, 2);
        let (claimed_tx, claimed_rx) = tokio::sync::oneshot::channel();
        let (defer_tx, defer_rx) = tokio::sync::oneshot::channel();
        let mut delivery = Some((claimed_tx, defer_rx));

        let cleanup = ClaimCleanup::new();
        let clock = tick_with(&state, &cleanup, now, |_| false, |claimed| {
            assert_eq!((claimed.run_count, claimed.enabled), (1, true));
            let (claimed_tx, defer_rx) = delivery.take().unwrap();
            claimed_tx.send(()).unwrap();
            async move {
                defer_rx.await.unwrap();
                DeliverStatus::Deferred
            }
        });
        let run_now = async {
            claimed_rx.await.unwrap();
            let mut manual = std::pin::pin!(claim_manual(&state, &schedule.id));
            // Let Run Now attempt its advance before automatic delivery can defer.
            let first = std::future::poll_fn(|cx| std::task::Poll::Ready(manual.as_mut().poll(cx))).await;
            defer_tx.send(()).unwrap();
            match first {
                std::task::Poll::Ready(result) => result.unwrap(),
                std::task::Poll::Pending => manual.await.unwrap(),
            }
        };
        let (_, (manual, _schedule)) = tokio::join!(clock, run_now);
        let store = state.store.lock().unwrap();
        let restored = get(&store, &schedule.id).unwrap();
        assert_eq!((restored.run_count, restored.enabled, restored.next_run_at), (1, true, schedule.next_run_at));
        let run = record_run(&store, &manual, now + 1, "started", "", true).unwrap();
        assert_eq!(run.sequence, 1);
    }

    #[test]
    fn deferred_once_claim_restores_due_time_after_disable() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let now = crate::storage::now();
        let session = store.create_session(&project, "codex", "default", "ask").unwrap();
        let schedule = create(&store, &ScheduleInput {
            session_id: session.id,
            prompt: "Check the build".into(),
            kind: "once".into(),
            run_at: Some(now + 60_000),
            ..Default::default()
        }, "user", None, now).unwrap();
        let due_at = schedule.next_run_at.unwrap();
        let claimed = claim_checked_due(&store, due_at, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        assert_eq!((claimed.after.run_count, claimed.after.last_run_at, claimed.after.next_run_at), (1, Some(due_at), None));
        let disabled = set_enabled(&store, &schedule.id, false, due_at).unwrap();

        assert!(restore_unstarted(&store, &claimed).unwrap());
        let restored = get(&store, &schedule.id).unwrap();
        assert_eq!(restored.run_count, 0);
        assert_eq!(restored.last_run_at, None);
        assert_eq!(restored.next_run_at, schedule.next_run_at);
        assert!(!restored.enabled);
        assert_eq!(restored.updated_at, disabled.updated_at);
    }

    #[test]
    fn deferred_after_final_run_restores_enabled_and_due_trigger() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let now = crate::storage::now();
        let schedule = triggered_after(&store, &project, now, 1);
        let claimed = claim_checked_due(&store, now, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        assert_eq!((claimed.after.run_count, claimed.after.enabled), (1, false));

        assert!(restore_unstarted(&store, &claimed).unwrap());
        assert_eq!(get(&store, &schedule.id).unwrap(), schedule);
    }

    #[test]
    fn deferred_after_final_run_respects_same_millisecond_disable() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let now = crate::storage::now();
        let schedule = triggered_after(&store, &project, now, 1);
        let claimed = claim_checked_due(&store, now, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        let disabled = set_enabled(&store, &schedule.id, false, now).unwrap();

        assert!(restore_unstarted(&store, &claimed).unwrap());
        let restored = get(&store, &schedule.id).unwrap();
        assert_eq!((restored.run_count, restored.enabled, restored.next_run_at), (0, false, schedule.next_run_at));
        assert_eq!(restored.updated_at, disabled.updated_at);
    }

    #[test]
    fn deferred_after_claim_respects_deletion() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let now = crate::storage::now();
        let schedule = triggered_after(&store, &project, now, 2);
        let claimed = claim_checked_due(&store, now, &(&schedule.id, &schedule.session_id)).unwrap().unwrap();
        delete(&store, &schedule.id).unwrap();

        assert!(!restore_unstarted(&store, &claimed).unwrap());
        assert!(get(&store, &schedule.id).is_err());
    }

    #[tokio::test]
    async fn manual_send_winning_admission_queues_the_scheduled_prompt() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let (schedule, due_at) = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "codex", "default", "ask").unwrap();
            let schedule = create(&store, &ScheduleInput {
                session_id: session.id,
                prompt: "Check the build".into(),
                kind: "interval".into(),
                interval_minutes: Some(5),
                ..Default::default()
            }, "user", None, now).unwrap();
            let due_at = schedule.next_run_at.unwrap();
            let claimed = take_checked_due(&store, due_at, &(&schedule.id, &schedule.session_id))
                .unwrap()
                .unwrap();
            (claimed, due_at)
        };

        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut notified = false;
        let run = deliver_message(
            &state,
            &schedule,
            false,
            due_at,
            false,
            AgentPlan::Keep,
            |_| {
                // The manual send claims the idle thread after the scheduler's busy check.
                let mut agents = crate::run_requests::lock_agents(&state.agents).unwrap();
                assert!(agents
                    .insert(schedule.session_id.clone(), crate::RunningAgent::new(tx.clone(), Default::default()))
                    .is_none());
                let admission = crate::check_run_available(&state, &agents, &schedule.session_id);
                assert_eq!(admission.as_ref().err().map(String::as_str), Some(crate::ALREADY_RUNNING_ERROR));
                std::future::ready(admission)
            },
            || notified = true,
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(run.outcome, "queued");
        assert_eq!(run.detail, "Queued behind the running turn");
        assert!(notified);
        let store = state.store.lock().unwrap();
        let queued = message_queue::list(&store, Some(&schedule.session_id)).unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].text, message(&schedule, false, due_at));
        let failures: i64 = store.db.query_row(
            "SELECT consecutive_failures FROM task_schedules WHERE id=?1",
            [&schedule.id],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(failures, 0);
        assert!(get(&store, &schedule.id).unwrap().enabled);
    }

    #[test]
    fn automatic_one_shot_plans_with_the_held_store_and_releases_it() {
        for (cloud, expected) in [(false, AgentPlan::Keep), (true, AgentPlan::Skip(AGENT_CLOUD_SKIP))] {
            let (state, project) = crate::concurrent_task_tests::test_state();
            let now = crate::storage::now();
            let due = now + 1_000;
            let schedule = {
                let store = state.store.lock().unwrap();
                let session = store.create_session(&project, "codex", "default", "ask").unwrap();
                if cloud {
                    crate::cloud_agents::save(&store, &session.id, Some(&Default::default())).unwrap();
                }
                let once = create(&store, &ScheduleInput {
                    session_id: session.id, prompt: "Check build".into(), kind: "once".into(),
                    run_at: Some(due), agent_provider: cloud.then(|| "codex".into()),
                    agent_model: cloud.then(|| "default".into()), ..Default::default()
                }, "user", None, now).unwrap();
                take_checked_due(&store, due, &(&once.id, &once.session_id)).unwrap().unwrap()
            };
            let (done, finished) = std::sync::mpsc::channel();
            let worker = {
                let state = state.clone();
                std::thread::spawn(move || {
                    let plan = {
                        let store = crate::run_requests::lock_store(&state.store).unwrap();
                        delivery_agent_plan(&store, &schedule).unwrap()
                    };
                    done.send(plan).unwrap();
                })
            };
            let plan = finished.recv_timeout(std::time::Duration::from_secs(20)).expect("schedule planning blocked");
            assert!(state.store.try_lock().is_ok());
            worker.join().unwrap();
            assert_eq!(plan, expected);
        }
    }

    /// A pinned-agent fire on an idle thread switches the harness under one store lock (#585): it
    /// must finish rather than deadlock, and only a real harness change clears the usage limit.
    #[test]
    fn a_pinned_agent_switch_on_an_idle_thread_finishes_and_clears_only_a_changed_limit() {
        for (provider, cleared) in [("claude", true), ("codex", false)] {
            let (state, project) = crate::concurrent_task_tests::test_state();
            let now = crate::storage::now();
            let schedule = {
                let store = state.store.lock().unwrap();
                let session = store.create_session(&project, "codex", "default", "ask").unwrap();
                store.set_limited(&session.id, Some(now + 60_000)).unwrap();
                create(&store, &ScheduleInput {
                    session_id: session.id,
                    prompt: "Check the build".into(),
                    kind: "interval".into(),
                    interval_minutes: Some(5),
                    ..Default::default()
                }, "user", None, now).unwrap()
            };
            let (done, finished) = std::sync::mpsc::channel();
            let worker = {
                let (state, schedule) = (state.clone(), schedule.clone());
                std::thread::spawn(move || {
                    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
                    let plan = AgentPlan::Switch { provider: provider.into(), model: "default".into(), effort: None };
                    let run = runtime.block_on(deliver_message(&state, &schedule, false, now, false, plan, |_| std::future::ready(Ok(())), || {}));
                    let _ = done.send(run);
                })
            };
            let run = finished
                .recv_timeout(std::time::Duration::from_secs(20))
                .unwrap_or_else(|_| panic!("deliver_message deadlocked switching to {provider}"))
                .unwrap()
                .unwrap();
            worker.join().unwrap();
            assert_eq!(run.outcome, "started", "{provider}");
            assert_eq!(run.detail, format!("Started a turn on {provider} · default"));
            let store = state.store.lock().unwrap();
            let session = store.session(&schedule.session_id).unwrap();
            assert_eq!(session.provider, provider);
            assert_eq!(session.limited_at.is_none(), cleared, "{provider}: the limit is cleared only when the harness changed");
        }
    }

    #[test]
    fn an_overlapping_due_scan_cannot_consume_an_unchecked_console_one_shot() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let store = state.store.lock().unwrap();
        let regular = store.create_session(&project, "codex", "default", "ask").unwrap();
        let console = store.create_session(&project, "codex", "default", "ask").unwrap();
        let now = crate::storage::now();
        let schedule = |session_id: &str, at| {
            create(&store, &ScheduleInput {
                session_id: session_id.into(),
                prompt: "Check the build".into(),
                kind: "once".into(),
                run_at: Some(at),
                ..Default::default()
            }, "user", None, now).unwrap()
        };
        for offset in 0..20 {
            schedule(&regular.id, now + offset);
        }
        let one_shot = schedule(&console.id, now + 20);
        let now = now + 20;
        // Two ticks read the same batch before either advances it.
        let first = due(&store, now).unwrap();
        let second = due(&store, now).unwrap();
        assert_eq!(first.len(), 20);
        assert!(first.iter().all(|schedule| schedule.session_id == regular.id));
        let take = |batch: &[TaskSchedule]| {
            batch.iter().filter(|schedule| schedule.session_id != console.id)
                .filter_map(|schedule| take_checked_due(&store, now, &(schedule.id.as_str(), schedule.session_id.as_str())).unwrap())
                .collect::<Vec<_>>()
        };
        assert_eq!(take(&first).len(), 20);
        assert!(take(&second).is_empty());
        // The next tick sees the console thread and holds the one-shot.
        let third = due(&store, now).unwrap();
        assert_eq!(third[0].id, one_shot.id);
        assert!(take(&third).is_empty());
        let held = get(&store, &one_shot.id).unwrap();
        assert_eq!((held.run_count, held.enabled, held.next_run_at), (0, true, Some(now)));
    }

    #[tokio::test]
    async fn install_defers_a_one_shot_until_the_next_tick() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let due = now + 1000;
        let schedule = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "codex", "default", "ask").unwrap();
            create(&store, &ScheduleInput {
                session_id: session.id, prompt: "Check build".into(), kind: "once".into(),
                run_at: Some(due), ..Default::default()
            }, "user", None, now).unwrap()
        };
        let _updates = crate::app_updates::test_install_lock();
        {
            use futures_util::FutureExt;
            let _install = crate::app_updates::test_begin_install(&state).unwrap();
            tick_with(&state, &CLAIM_CLEANUP, due, |_| false, |_| async { panic!("automatic claim during install") }).await;
            let manual = claim_manual(&state, &schedule.id).now_or_never().unwrap();
            let saved = get(&state.store.lock().unwrap(), &schedule.id).unwrap();
            assert_eq!((saved.run_count, saved.enabled, saved.next_run_at), (0, true, Some(due)));
            assert_eq!(manual.err().as_deref(), Some(crate::APP_INSTALL_ERROR));
        }
        {
            let mut refused = false;
            tick_with(&state, &CLAIM_CLEANUP, due, |_| false, |s| {
                assert_eq!(get(&state.store.lock().unwrap(), &s.id).unwrap().run_count, 1);
                assert!(crate::app_updates::test_begin_install(&state).is_err());
                refused = true;
                std::future::ready(DeliverStatus::Deferred)
            }).await;
            assert!(refused);
            let saved = get(&state.store.lock().unwrap(), &schedule.id).unwrap();
            assert_eq!((saved.run_count, saved.enabled, saved.next_run_at), (0, true, Some(due)));
            drop(crate::app_updates::test_begin_install(&state).unwrap());
        }
        let mut attempts = Vec::new();
        for tick in due..=due + 2 {
            let state = &*state;
            tick_with(state, &ClaimCleanup::new(), tick, |_| false, |s| {
                attempts.push(tick);
                async move {
                    let result = deliver_message(state, &s, false, tick, false, AgentPlan::Keep,
                        |_| std::future::ready(if tick == due { Err(crate::APP_INSTALL_ERROR.into()) } else { Ok(()) }),
                        || panic!("idle thread")).await.unwrap();
                    if result.is_none() { DeliverStatus::Deferred } else { DeliverStatus::Settled }
                }
            }).await;
        }
        assert_eq!(attempts, [due, due + 1]);
        assert_eq!(get(&state.store.lock().unwrap(), &schedule.id).unwrap().run_count, 1);
    }

    #[tokio::test]
    async fn shutdown_during_delivery_leaves_the_next_one_shot_due() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let (first, second) = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "codex", "default", "ask").unwrap();
            let one_shot = |at| {
                create(&store, &ScheduleInput {
                    session_id: session.id.clone(),
                    prompt: "Check the build".into(),
                    kind: "once".into(),
                    run_at: Some(at),
                    ..Default::default()
                }, "user", None, now).unwrap()
            };
            (one_shot(now + 1_000), one_shot(now + 2_000))
        };

        let mut delivered = Vec::new();
        tick_with(&state, &ClaimCleanup::new(), now + 2_000, |_| false, |schedule| {
            delivered.push(schedule.id);
            async {
                state.shutdown.store(1, Ordering::SeqCst);
                DeliverStatus::Settled
            }
        })
        .await;
        assert_eq!(delivered, [first.id]);

        let store = state.store.lock().unwrap();
        let kept = get(&store, &second.id).unwrap();
        assert_eq!((kept.run_count, kept.enabled, kept.next_run_at), (0, true, second.next_run_at));
    }

    #[tokio::test]
    async fn tick_does_not_consume_due_one_shot_or_record_failure_during_shutdown() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let due_at = now + 1_000;
        let one_shot = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "codex", "default", "ask").unwrap();
            create(&store, &ScheduleInput {
                session_id: session.id,
                prompt: "Check the build".into(),
                kind: "once".into(),
                run_at: Some(due_at),
                ..Default::default()
            }, "user", None, now).unwrap()
        };
        state.shutdown.store(1, Ordering::SeqCst);
        let mut delivered = 0usize;
        tick_with(&state, &ClaimCleanup::new(), due_at, |_| false, |_| {
            delivered += 1;
            std::future::ready(DeliverStatus::Settled)
        })
        .await;
        assert_eq!(delivered, 0, "shutdown must prevent schedule delivery");
        {
            let store = state.store.lock().unwrap();
            let kept = get(&store, &one_shot.id).unwrap();
            let failures: i64 = store
                .db
                .query_row("SELECT consecutive_failures FROM task_schedules WHERE id=?1", [&one_shot.id], |r| r.get(0))
                .unwrap();
            assert_eq!(
                (kept.run_count, kept.enabled, kept.next_run_at, kept.last_run_at, failures),
                (0, true, Some(due_at), None, 0),
                "due one-shot must remain unconsumed during shutdown"
            );
            assert!(
                crate::schedules::runs(&store, None, Some(&one_shot.id), 10).unwrap().is_empty(),
                "no failed run may be recorded during shutdown"
            );
        }
        // Clearing shutdown confirms the schedule is genuinely due and consumed normally.
        state.shutdown.store(0, Ordering::SeqCst);
        tick_with(&state, &ClaimCleanup::new(), due_at, |_| false, |_| {
            delivered += 1;
            std::future::ready(DeliverStatus::Settled)
        })
        .await;
        assert_eq!(delivered, 1);
        let store = state.store.lock().unwrap();
        let consumed = get(&store, &one_shot.id).unwrap();
        assert_eq!((consumed.run_count, consumed.enabled, consumed.next_run_at), (1, false, None));
    }

    #[tokio::test]
    async fn console_acquired_mid_batch_leaves_second_due_one_shot_unconsumed() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let (first, second, second_sid) = {
            let store = state.store.lock().unwrap();
            let s1 = store.create_session(&project, "codex", "default", "ask").unwrap();
            let s2 = store.create_session(&project, "codex", "default", "ask").unwrap();
            let make = |sid: &str, at: i64| {
                create(&store, &ScheduleInput {
                    session_id: sid.into(),
                    prompt: "Check build".into(),
                    kind: "once".into(),
                    run_at: Some(at),
                    ..Default::default()
                }, "user", None, now).unwrap()
            };
            (make(&s1.id, now + 1_000), make(&s2.id, now + 2_000), s2.id)
        };

        let held_consoles = std::sync::Mutex::new(HashSet::<String>::new());
        let mut delivered = Vec::new();
        tick_with(
            &state,
            &ClaimCleanup::new(),
            now + 2_000,
            |sid| held_consoles.lock().unwrap().contains(sid),
            |schedule| {
                delivered.push(schedule.id.clone());
                let second_sid = second_sid.clone();
                let held_consoles = &held_consoles;
                async move {
                    // While the first due schedule awaits delivery, the second thread opens a console.
                    held_consoles.lock().unwrap().insert(second_sid);
                    DeliverStatus::Settled
                }
            },
        )
        .await;

        assert_eq!(delivered, [first.id]);
        let store = state.store.lock().unwrap();
        let kept = get(&store, &second.id).unwrap();
        assert_eq!(
            (kept.run_count, kept.enabled, kept.next_run_at, kept.last_run_at),
            (0, true, Some(now + 2_000), None),
            "second due one-shot must not be consumed once its thread opens a console mid-batch"
        );
    }

    #[test]
    fn console_refusal_is_deferred_even_after_the_console_closes() {
        let (state, _) = crate::concurrent_task_tests::test_state();
        assert!(!console_only(&state, "task"));
        assert!(is_deferred_admission_error(crate::CONSOLE_RUNNING_ERROR));

        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut agents = crate::run_requests::lock_agents(&state.agents).unwrap();
        agents.insert("task".into(), crate::RunningAgent::new(tx, Default::default()));
        let error = crate::check_run_available(&state, &agents, "task").unwrap_err();
        assert_eq!(error, crate::ALREADY_RUNNING_ERROR);
        assert!(!is_deferred_admission_error(&error));
    }

    #[tokio::test]
    async fn quit_between_claim_and_admission_waits_for_one_shot_restoration() {
        let _serial = GLOBAL_CLAIM_CLEANUP_TEST_LOCK.lock().await;
        let _updates = crate::app_updates::test_install_lock();
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let due_at = now + 1_000;
        let one_shot = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "codex", "default", "ask").unwrap();
            create(&store, &ScheduleInput {
                session_id: session.id,
                prompt: "Check build".into(),
                kind: "once".into(),
                run_at: Some(due_at),
                ..Default::default()
            }, "user", None, now).unwrap()
        };

        let resume_delivery = tokio::sync::Notify::new();
        let tick = tick_with(&state, &CLAIM_CLEANUP, due_at, |_| false, |schedule| {
            // Confirm the schedule was already advanced in SQLite when delivery started.
            {
                let store = state.store.lock().unwrap();
                let mid = get(&store, &schedule.id).unwrap();
                assert_eq!((mid.run_count, mid.enabled, mid.next_run_at), (1, false, None));
            }
            let state = &state;
            let resume_delivery = &resume_delivery;
            async move {
                resume_delivery.notified().await;
                let agents = crate::run_requests::lock_agents(&state.agents).unwrap();
                let err = crate::check_run_available(state, &agents, &schedule.session_id).unwrap_err();
                assert_eq!(err, crate::SHUTDOWN_ERROR);
                assert!(is_deferred_admission_error(&err));
                DeliverStatus::Deferred
            }
        });
        tokio::pin!(tick);
        assert!(futures_util::poll!(tick.as_mut()).is_pending());

        // Start quitting with an empty registry while delivery is still suspended.
        assert!(crate::run_requests::lock_agents(&state.agents).unwrap().is_empty());
        state.shutdown.store(1, Ordering::SeqCst);
        let cleanup = wait_for_claim_cleanup(Instant::now() + std::time::Duration::from_secs(12));
        tokio::pin!(cleanup);
        assert!(futures_util::poll!(cleanup.as_mut()).is_pending());
        resume_delivery.notify_one();
        tick.await;
        assert!(futures_util::poll!(cleanup).is_ready());

        let store = state.store.lock().unwrap();
        let restored = get(&store, &one_shot.id).unwrap();
        let failures: i64 = store
            .db
            .query_row("SELECT consecutive_failures FROM task_schedules WHERE id=?1", [&one_shot.id], |r| r.get(0))
            .unwrap();
        assert_eq!(
            (restored.run_count, restored.enabled, restored.next_run_at, restored.last_run_at, failures),
            (0, true, Some(due_at), None, 0),
            "unstarted one-shot rejected by shutdown must be restored enabled and due"
        );
        assert!(crate::schedules::runs(&store, None, Some(&one_shot.id), 10).unwrap().is_empty());
    }

    #[tokio::test]
    async fn restore_does_not_overwrite_external_edit_during_deferred_delivery() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let due_at = now + 1_000;
        let one_shot = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "codex", "default", "ask").unwrap();
            create(&store, &ScheduleInput {
                session_id: session.id,
                prompt: "Check build".into(),
                kind: "once".into(),
                run_at: Some(due_at),
                ..Default::default()
            }, "user", None, now).unwrap()
        };

        tick_with(&state, &ClaimCleanup::new(), due_at, |_| false, |schedule| {
            // Simulate a user editing the schedule while delivery is in flight.
            let store = state.store.lock().unwrap();
            store.db.execute(
                "UPDATE task_schedules SET prompt='Updated by user', updated_at=updated_at+1 WHERE id=?1",
                [&schedule.id],
            ).unwrap();
            std::future::ready(DeliverStatus::Deferred)
        })
        .await;

        let store = state.store.lock().unwrap();
        let after = get(&store, &one_shot.id).unwrap();
        assert_eq!(after.prompt, "Updated by user");
        assert!(!after.enabled);
        assert_eq!(after.run_count, 0);
        assert_eq!(after.last_run_at, None);
        assert_eq!(after.next_run_at, Some(due_at));
    }

    #[tokio::test]
    async fn pre_run_rate_limit_retries_on_next_fallback_with_handoff_note() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let schedule = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "claude", "opus", "ask").unwrap();
            create(&store, &ScheduleInput {
                session_id: session.id,
                prompt: "Check build".into(),
                kind: "interval".into(),
                interval_minutes: Some(5),
                agent_provider: Some("claude".into()),
                agent_model: Some("opus".into()),
                agent_effort: Some("high".into()),
                fallback_chain: Some(vec![crate::schedules::AgentFallback {
                    provider: "codex".into(),
                    model: "gpt-5.2-codex".into(),
                    effort: Some("medium".into()),
                }]),
                ..Default::default()
            }, "user", None, now).unwrap()
        };

        let mut sent = Vec::new();
        let plan = AgentPlan::Switch { provider: "claude".into(), model: "opus".into(), effort: Some("high".into()) };
        let run = deliver_message(
            &state,
            &schedule,
            false,
            now,
            false,
            plan,
            |text| {
                sent.push(text);
                let res = if sent.len() == 1 {
                    Err("API Error: 429 Too Many Requests".to_owned())
                } else {
                    Ok(())
                };
                std::future::ready(res)
            },
            || {},
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(sent.len(), 2);
        assert!(sent[1].contains("[Scheduled run fallback: claude · opus (high) could not finish this run (API Error: 429 Too Many Requests)."));
        assert!(sent[1].contains("Continue it on codex · gpt-5.2-codex (medium)."));
        assert_eq!(run.outcome, "started");
        assert_eq!(run.provider.as_deref(), Some("codex"));
        assert_eq!(run.model.as_deref(), Some("gpt-5.2-codex"));
        assert_eq!(run.effort.as_deref(), Some("medium"));
        assert_eq!(run.fallback_from.as_deref(), Some("claude · opus (high)"));
        let store = state.store.lock().unwrap();
        let session = store.session(&schedule.session_id).unwrap();
        assert_eq!(session.provider, "codex");
        assert_eq!(session.model, "gpt-5.2-codex");
        assert_eq!(session.reasoning_effort.as_deref(), Some("medium"));
    }

    #[tokio::test]
    async fn a_completed_thread_is_reopened_and_its_scheduled_turn_starts() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let schedule = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "claude", "opus", "ask").unwrap();
            let schedule = create(&store, &ScheduleInput {
                session_id: session.id.clone(),
                prompt: "Check the payment".into(),
                kind: "interval".into(),
                interval_minutes: Some(5),
                ..Default::default()
            }, "user", None, now).unwrap();
            store.set_task_stage(&session.id, "completed").unwrap();
            schedule
        };

        let run = deliver_message(&state, &schedule, false, now, false, AgentPlan::Keep, |text| {
            std::future::ready(state.store.lock().unwrap().begin_task_turn(&schedule.session_id, &text).map(|_| ()))
        }, || {}).await.unwrap().unwrap();

        assert_eq!((run.outcome.as_str(), run.detail.as_str()), ("started", "Started a turn"));
        let store = state.store.lock().unwrap();
        assert_eq!(store.session(&schedule.session_id).unwrap().task_stage, "in_progress");
    }

    #[tokio::test]
    async fn a_run_that_meets_an_agent_update_waits_instead_of_failing() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let schedule = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "claude", "opus", "ask").unwrap();
            create(&store, &ScheduleInput {
                session_id: session.id,
                prompt: "Check build".into(),
                kind: "interval".into(),
                interval_minutes: Some(5),
                ..Default::default()
            }, "user", None, now).unwrap()
        };

        let run = deliver_message(&state, &schedule, false, now, false, AgentPlan::Keep, |_| {
            std::future::ready(Err(crate::agent_updates::INSTALL_ERROR.to_owned()))
        }, || {}).await.unwrap();

        assert!(run.is_none(), "deferred, so the clock restores the claim");
    }

    #[test]
    fn a_new_task_run_waits_for_the_agent_update_before_making_its_task() {
        let source = include_str!("firing.rs");
        let run = &source[source.find("async fn start_new_task(").unwrap()..];
        let wait = run.find("if !manual && crate::agent_updates::ensure_not_installing().is_err() {\n            return Ok(None);").expect("waits for the install");
        assert!(wait < run.find("create_run_task(&store").unwrap());
    }

    /// The other computer may have taken the message before the link dropped: sending it again on
    /// a fallback would run the schedule twice there.
    #[tokio::test]
    async fn a_thread_that_runs_elsewhere_gets_one_send_and_no_fallback() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let schedule = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "claude", "opus", "ask").unwrap();
            create(&store, &ScheduleInput {
                session_id: session.id,
                prompt: "Check build".into(),
                kind: "interval".into(),
                interval_minutes: Some(5),
                fallback_chain: Some(vec![crate::schedules::AgentFallback { provider: "codex".into(), model: "default".into(), effort: None }]),
                ..Default::default()
            }, "user", None, now).unwrap()
        };
        let mut sent = 0;
        let run = deliver_message(&state, &schedule, false, now, false, AgentPlan::Elsewhere, |_| {
            sent += 1;
            std::future::ready(Err("The connection to the relay was lost.".to_owned()))
        }, || {}).await.unwrap().unwrap();
        assert_eq!((sent, run.outcome.as_str()), (1, "failed"));
        assert_eq!(state.store.lock().unwrap().session(&schedule.session_id).unwrap().provider, "claude");
    }

    #[tokio::test]
    async fn already_limited_primary_skips_straight_to_fallback() {
        let (state, project) = crate::concurrent_task_tests::test_state();
        let now = crate::storage::now();
        let schedule = {
            let store = state.store.lock().unwrap();
            let session = store.create_session(&project, "claude", "opus", "ask").unwrap();
            store.set_limited(&session.id, Some(now + 3_600_000)).unwrap();
            create(&store, &ScheduleInput {
                session_id: session.id,
                prompt: "Check build".into(),
                kind: "interval".into(),
                interval_minutes: Some(5),
                agent_provider: Some("claude".into()),
                agent_model: Some("opus".into()),
                agent_effort: Some("high".into()),
                fallback_chain: Some(vec![crate::schedules::AgentFallback {
                    provider: "antigravity".into(),
                    model: "gemini-3-pro".into(),
                    effort: Some("high".into()),
                }]),
                ..Default::default()
            }, "user", None, now).unwrap()
        };

        let mut sent = Vec::new();
        let plan = AgentPlan::Switch { provider: "claude".into(), model: "opus".into(), effort: Some("high".into()) };
        let run = deliver_message(
            &state,
            &schedule,
            false,
            now,
            false,
            plan,
            |text| {
                sent.push(text);
                std::future::ready(Ok(()))
            },
            || {},
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains("already rate-limited"));
        assert_eq!(run.provider.as_deref(), Some("antigravity"));
        assert_eq!(run.model.as_deref(), Some("gemini-3-pro"));
        assert_eq!(run.effort.as_deref(), Some("high"));
        assert_eq!(run.fallback_from.as_deref(), Some("claude · opus (high)"));
        let store = state.store.lock().unwrap();
        let session = store.session(&schedule.session_id).unwrap();
        assert_eq!(session.provider, "antigravity");
        assert!(session.limited_at.is_none());
    }
}
