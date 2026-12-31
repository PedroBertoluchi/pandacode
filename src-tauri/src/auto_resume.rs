use crate::AppState;
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

use crate::{storage::{now, Store}, providers::{diagnostics, failure::{classify, offline, FailureClass}, RunConfig}};
use rusqlite::{params, OptionalExtension};
use std::sync::{Mutex, atomic::{AtomicBool, Ordering}};
use tauri::Emitter;

mod network;

const NETWORK: &str = "network";
const NETWORK_ATTEMPTS: u32 = 8;
const NETWORK_TOTAL: u32 = 20;
const PROMPT: &str = "PandaCode restarted in the middle of this turn (update or recovery). Continue where you left off. Check what is already done. Never repeat external actions. If an outcome is uncertain, stop and ask.";

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS turn_recovery(
    sid TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    turn INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    provider TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, project TEXT NOT NULL,
    resume TEXT, phase TEXT NOT NULL, attempts INTEGER NOT NULL, stamp INTEGER NOT NULL,
    account TEXT NOT NULL DEFAULT '')";

pub(super) fn begin(store: &Store, config: &RunConfig, turn: i64, plain: bool) {
    let sid = &config.session_id;
    let eligible = plain && config.auto_retry && config.goal.is_none() && config.install_lock.is_none()
        && config.skill.is_none() && config.images.is_empty()
        && matches!(config.provider.as_str(), "codex" | "claude")
        && crate::slash_commands::split_command(config.prompt.trim()).is_none();
    let result = if eligible {
        store.db.execute("INSERT OR REPLACE INTO turn_recovery
            SELECT id,?2,provider,model,mode,project_id,NULL,'starting',0,?3,'' FROM sessions WHERE id=?1",
            params![sid,turn,now()])
    } else {
        store.db.execute("DELETE FROM turn_recovery WHERE sid=?1", [sid])
    };
    if result.is_err() {
        eprintln!("Could not initialize turn recovery.");
    }
}

pub(super) struct Activity {
    turn: i64,
    started: AtomicBool,
    blocked: AtomicBool,
}

impl Activity {
    pub(super) fn new(turn: i64) -> Self {
        Self { turn, started: AtomicBool::new(false), blocked: AtomicBool::new(false) }
    }

    pub(super) fn observe(&self, store: &Mutex<Store>, event: &crate::AgentEvent) {
        if self.blocked.load(Ordering::SeqCst) { return; }
        let failed_boundary = event.kind == "turn_complete"
            && event.data.as_ref().is_some_and(|data| data["status"] == "failed");
        let unsafe_event = (crate::claude_reserve::progress(event) && !failed_boundary) || event.kind == "limited";
        if unsafe_event {
            if self.blocked.swap(true, Ordering::SeqCst) { return; }
        } else if !matches!(event.kind.as_str(), "text" | "thinking" | "turn_start") || self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(db) = store.lock() {
            let updated = if unsafe_event {
                db.db.execute("DELETE FROM turn_recovery WHERE sid=?1 AND turn=?2 AND phase<>'held'", params![event.session_id,self.turn])
            } else {
                let account = db.db.query_row("SELECT provider FROM turn_recovery WHERE sid=?1", [&event.session_id], |r| r.get::<_,String>(0))
                    .map(|provider| account(&event.session_id,&provider)).unwrap_or_default();
                db.db.execute("UPDATE turn_recovery SET phase='active',resume=(SELECT resume_id FROM sessions WHERE id=?1),account=?3
                    WHERE sid=?1 AND turn=?2 AND phase='starting'", params![event.session_id,self.turn,account])
            };
            if let Err(error) = updated {
                eprintln!("Could not update turn recovery: {error}");
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Ticket {
    turn: i64,
    last: i64,
    attempts: u32,
    phase: String,
    stamp: i64,
    provider: String,
    account: String,
}

impl Ticket {
    pub(super) fn delay(&self) -> i64 {
        match self.attempts {
            0 => 5_000,
            1 => 30_000,
            n => (60_000 * i64::from(n - 1)).min(300_000),
        }
    }

    pub(super) fn network(&self) -> bool {
        self.phase == NETWORK
    }

    pub(super) fn cancellable_for(&self) -> i64 {
        if self.network() { RECENT_MS } else { self.delay() }
    }
}

fn account(sid: &str, provider: &str) -> String {
    crate::connections::for_task(sid, provider).map_or_else(String::new, |connection| connection.id)
}

fn recorded(store: &Store) -> crate::Result<bool> {
    store.db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_recovery')", [], |r| r.get(0))
        .map_err(|e|e.to_string())
}

fn pending(store: &Store, sid: &str) -> crate::Result<Option<Ticket>> {
    store.db.query_row("SELECT r.turn,CASE r.phase WHEN 'network' THEN 0 ELSE (SELECT max(id) FROM messages WHERE session_id=s.id) END,
        r.attempts,r.phase,r.stamp,r.provider,r.account FROM sessions s JOIN turn_recovery r ON r.sid=s.id
        WHERE s.id=?1 AND s.provider=r.provider AND s.model=r.model AND s.mode=r.mode AND s.project_id=r.project
        AND s.resume_id=r.resume AND length(trim(r.resume))>0
        AND s.stop_requested=0 AND s.archived=0 AND s.draft=0 AND s.task_stage<>'completed'
        AND s.remote_device IS NULL AND s.cloud IS NULL AND s.goal_state IS NULL AND s.limited_at IS NULL
        AND s.pandaos_install_locked=0 AND r.stamp>=?2 AND s.status='error'
        AND (r.phase IN ('memory','disconnect','exit') AND r.attempts<2 OR r.phase='network' AND r.attempts<?3
            AND (SELECT count(*) FROM messages WHERE session_id=?1 AND id>r.turn AND role='system' AND content LIKE ?4||'. Resuming %')<?5)
        AND EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND id=r.turn AND role='user')
        AND NOT EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND id>r.turn AND CASE r.phase WHEN 'network' THEN role='user' AND created_at>r.stamp
            ELSE role NOT IN ('assistant','thinking','changes','error','system') END)
        AND (r.phase='network' OR NOT EXISTS(SELECT 1 FROM queued_messages WHERE session_id=?1))
        AND NOT EXISTS(SELECT 1 FROM running_tools WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM running_subagents WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM bot_threads WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM bot_tasks WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM architect_workers WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM architect_team_meta WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM machine_threads WHERE session_id=?1)
        AND (r.phase='network' OR NOT EXISTS(SELECT 1 FROM task_schedule_runs WHERE session_id=?1 AND at>=(SELECT created_at FROM messages WHERE id=r.turn)))",
        params![sid,now()-RECENT_MS,NETWORK_ATTEMPTS,cause_text(NETWORK),NETWORK_TOTAL], |r| Ok(Ticket { turn:r.get(0)?,last:r.get(1)?,attempts:r.get(2)?,phase:r.get(3)?,stamp:r.get(4)?,provider:r.get(5)?,account:r.get(6)? }))
        .optional().map_err(|e|e.to_string())
        .map(|ticket| ticket.filter(|ticket| ticket.account == account(sid,&ticket.provider)))
}

#[derive(Debug, PartialEq, Eq)]
enum Next {
    Recover(Ticket),
    Continue,
    Manual,
}

fn next(store: &Store, sid: &str) -> crate::Result<Next> {
    let recorded = recorded(store)?;
    if recorded {
        if let Some(ticket) = pending(store, sid)? {
            return Ok(Next::Recover(ticket));
        }
    }
    let held: bool = recorded && store.db.query_row("SELECT EXISTS(SELECT 1 FROM turn_recovery WHERE sid=?1 AND phase='held')", [sid], |r| r.get::<_,bool>(0))
        .map_err(|e|e.to_string())?;
    let continues: bool = !held && store.db.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND status='interrupted'
        AND stop_requested=0 AND limited_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM queued_messages WHERE session_id=?1))", [sid], |r| r.get::<_,bool>(0))
        .map_err(|e|e.to_string())?;
    Ok(if continues { Next::Continue } else { Next::Manual })
}

pub(crate) fn hold_waiting(db: &rusqlite::Connection) -> crate::Result<()> {
    db.execute("INSERT OR REPLACE INTO turn_recovery
        SELECT s.id,max(m.id),coalesce(s.provider,''),coalesce(s.model,''),coalesce(s.mode,''),coalesce(s.project_id,''),NULL,'held',0,0,''
        FROM sessions s JOIN messages m ON m.session_id=s.id AND m.role='user'
        WHERE s.status='waiting' GROUP BY s.id", []).map(|_|()).map_err(|e|e.to_string())
}

fn failure_line(turn: i64, cause: &str, retry: bool, error: &str) -> String {
    format!("turn={turn} failure={cause} retry={retry} error={}", error.lines().collect::<Vec<_>>().join(" | "))
}

fn unresolved(id: &str, decision: &crate::Result<Next>) -> Option<(String, bool)> {
    match decision {
        Ok(Next::Manual) => Some((format!("interrupted task {id} requires manual review"), true)),
        Err(error) => Some((format!("could not verify interrupted task {id}: {error}"), false)),
        _ => None,
    }
}

fn out_of_memory(line: &str) -> bool {
    line.trim().strip_prefix("memory allocation of ").and_then(|s| s.strip_suffix(" bytes failed"))
        .is_some_and(|n| n.parse::<u64>().is_ok())
}

fn reason(provider: &str, error: &str) -> &'static str {
    if offline(error) { return NETWORK; }
    let rest = error.lines().filter(|line| !out_of_memory(line)).collect::<Vec<_>>().join("\n");
    match classify(provider,&rest) {
        FailureClass::Auth => "auth",
        FailureClass::Limit => "limit",
        _ if diagnostics::blocked(&rest) => "other",
        _ if error.starts_with(diagnostics::EXIT) && error.lines().last().is_some_and(out_of_memory) => "memory",
        _ if error.starts_with(diagnostics::EXIT) => "exit",
        _ if diagnostics::disconnected(error) => "disconnect",
        _ => "other",
    }
}

fn recover(db: &Store, sid: &str, effects: &Activity, cause: &str) -> crate::Result<Option<Ticket>> {
    if effects.blocked.load(Ordering::SeqCst) { return Ok(None); }
    stage(db,sid,effects.turn,cause)
}

pub(super) fn failed(app: &tauri::AppHandle, db: &Store, sid: &str, effects: &Activity, error: &str, safe: bool) -> Option<Ticket> {
    let cause = reason(&db.session(sid).ok()?.provider,error);
    let ticket = if safe && matches!(cause,"exit" | "memory" | "disconnect" | NETWORK) {
        if cause == NETWORK { stage_network(db,sid,effects.turn) } else { recover(db,sid,effects,cause) }.unwrap_or_else(|error| { note(app,&format!("could not save recovery state: {error}")); None })
    } else { None };
    note(app,&failure_line(effects.turn,cause,ticket.is_some(),error));
    ticket
}

fn stage(db: &Store, sid: &str, turn: i64, cause: &str) -> crate::Result<Option<Ticket>> {
    let n=db.db.execute("UPDATE turn_recovery SET phase=?3,stamp=?4 WHERE sid=?1 AND turn=?2 AND phase='active'",
            params![sid,turn,cause,now()]).map_err(|e|e.to_string())?;
    if n!=1 { return Ok(None); }
    let Some(ticket) = pending(db,sid)? else { return Ok(None) };
    db.message(sid,"system",&format!("{}. Resuming the saved conversation in {} seconds (attempt {} of 2). Press Stop or Esc to cancel.",
        cause_text(&ticket.phase),ticket.delay()/1000,ticket.attempts+1))?;
    pending(db,sid)
}

fn abandon(db: &Store, sid: &str, ticket: &Ticket) -> crate::Result<()> {
    db.db.execute("DELETE FROM turn_recovery WHERE sid=?1 AND turn=?2 AND stamp=?3 AND phase='network'",params![sid,ticket.turn,ticket.stamp])
        .map(|_|()).map_err(|e|e.to_string())
}

fn stage_network(db: &Store, sid: &str, turn: i64) -> crate::Result<Option<Ticket>> {
    let provider = db.session(sid)?.provider;
    db.db.execute("INSERT INTO turn_recovery
        SELECT id,?2,provider,model,mode,project_id,resume_id,'network',0,?3,?4 FROM sessions WHERE id=?1
        ON CONFLICT(sid) DO UPDATE SET provider=excluded.provider,model=excluded.model,mode=excluded.mode,project=excluded.project,
            resume=excluded.resume,phase=excluded.phase,stamp=excluded.stamp,account=excluded.account,
            attempts=CASE WHEN turn=excluded.turn THEN attempts ELSE 0 END,turn=excluded.turn
        WHERE phase<>'held'",
        params![sid,turn,now(),account(sid,&provider)]).map_err(|e|e.to_string())?;
    if pending(db,sid)?.is_none() {
        db.db.execute("DELETE FROM turn_recovery WHERE sid=?1 AND turn=?2 AND phase='network'",params![sid,turn]).map_err(|e|e.to_string())?;
        return Ok(None);
    }
    db.message(sid,"system",&format!("{}. This conversation continues by itself when the connection is back. Press Stop or Esc to cancel.",cause_text(NETWORK)))?;
    pending(db,sid)
}

pub(super) fn claim(store: &Store, sid: &str, ticket: &Ticket) -> crate::Result<()> {
    if pending(store,sid)?.as_ref()!=Some(ticket) {
        return Err("The interrupted turn changed.".into());
    }
    let updated = store.db.execute("UPDATE turn_recovery SET attempts=attempts+1,phase='starting',stamp=?2 WHERE sid=?1",
        params![sid,now()]).map_err(|e|e.to_string())?;
    if updated != 1 { return Err("Recovery was cancelled.".into()); }
    let limit = if ticket.network() { NETWORK_ATTEMPTS } else { 2 };
    store.message(sid,"system",&format!("{}. Resuming the saved conversation (attempt {} of {limit}).",cause_text(&ticket.phase),ticket.attempts+1))
}

fn cause_text(phase: &str) -> &'static str {
    match phase {
        "memory" => "The agent ran out of memory",
        "disconnect" => "The connection was interrupted",
        NETWORK => "The internet connection was lost",
        _ => "The agent exited unexpectedly",
    }
}

pub(super) fn launch(app: tauri::AppHandle, sid: String, ticket: Ticket) {
    tauri::async_runtime::spawn(async move {
        let delay = ticket.delay();
        let wait = (ticket.stamp.saturating_add(delay)-now()).clamp(0,delay);
        tokio::time::sleep(Duration::from_millis(wait as u64)).await;
        if ticket.network() {
            resume_online(app, sid, ticket).await;
        } else {
            resume(&app, &sid, ticket).await;
        }
    });
}

async fn resume_online(app: tauri::AppHandle, sid: String, ticket: Ticket) {
    let current = || app.state::<AppState>().store.lock().map_or(true, |db| pending(&db,&sid).map_or(true, |now| now.as_ref() == Some(&ticket)));
    let step = network::resume(&network::GATE, current, || network::online(&ticket.provider), || resume(&app, &sid, ticket.clone())).await;
    if step == network::Step::Started {
        crate::schedules::fallback::release_queue(&app, &sid, &["failed"]);
    } else {
        let forgotten = app.state::<AppState>().store.lock().map_err(|e|e.to_string()).and_then(|db| abandon(&db,&sid,&ticket));
        note(&app,&format!("turn={} no longer waits for the network: {step:?} {forgotten:?}",ticket.turn));
    }
}

async fn resume(app: &tauri::AppHandle, sid: &str, ticket: Ticket) -> bool {
    let turn = ticket.turn;
    let retry = crate::RetryTurn {
        message_id:turn, error_id:ticket.last, expected_provider:ticket.provider.clone(), text:String::new(),
        prompt:"Continue the interrupted turn from the saved conversation. Check what is already done. Never repeat external actions. If an outcome is uncertain, stop and ask.".into(),
        resume:true, reserve:None, recovery:Some(ticket),
    };
    let result = crate::launch_operation_admitted(app.clone(), app.state::<AppState>(), sid.to_owned(), None, None,
        crate::OperationAdmission { expected_project:None,goal:None,team:None,cloud_attach:false,kind:None,command:None,
            retry:Some(retry),origin:crate::turn_origin::Origin::Unattended }).await;
    match &result {
        Ok(_) => note(app,&format!("turn={turn} resumed=true")),
        Err(error) => note(app,&format!("turn={turn} resumed=false error={error}")),
    }
    if result.is_ok() { let _ = app.emit("sessions-changed", ()); }
    result.is_ok()
}
const RECENT_MS: i64 = 24 * 60 * 60 * 1000;
const SKIPPED_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const SETTLE: Duration = Duration::from_secs(10);
const RETRY: Duration = Duration::from_secs(30);
const ROUNDS: usize = 20;
const PLANNED: &str = "resume-after-restart.json";
const LOG: &str = "auto-resume.log";

fn planned_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join(PLANNED))
}

pub(crate) fn remember(app: &tauri::AppHandle, ids: &[String]) {
    let Some(path) = planned_path(app) else { return };
    if let Err(error) = std::fs::write(&path, serde_json::to_vec(ids).unwrap_or_default()) {
        note(app, &format!("could not remember the tasks to resume: {error}"));
    }
}

fn note(app: &tauri::AppHandle, line: &str) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    if let Ok(mut log) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join(LOG)) {
        let _ = writeln!(log, "{} {line}", crate::storage::now());
    }
}

#[tauri::command]
pub fn prepare_update_restart(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> crate::Result<()> {
    let cloud: HashSet<String> = state.store.lock().ok().and_then(|store| crate::cloud_agents::active_runs(&store).ok()).unwrap_or_default().into_iter().collect();
    let running: Vec<String> = crate::run_requests::lock_agents(&state.agents)
        .map_err(|e| e.to_string())?
        .keys()
        .filter(|id| !cloud.contains(*id))
        .cloned()
        .collect();
    note(&app, &format!("update restart with {} running", running.len()));
    remember(&app, &running);
    Ok(())
}

fn take_planned(path: &Path) -> Vec<String> {
    let Ok(bytes) = std::fs::read(path) else { return Vec::new() };
    let _ = std::fs::remove_file(path);
    serde_json::from_slice(&bytes).unwrap_or_default()
}

pub(crate) fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SETTLE).await;
        let planned = planned_path(&app).map(|path| take_planned(&path)).unwrap_or_default();
        let since = crate::storage::now() - RECENT_MS;
        match app.state::<AppState>().store.lock().map_err(|_| "the store is unavailable".to_string()).and_then(|store| skipped(&store, since)) {
            Ok(ids) => ids.iter().for_each(|id| note(&app, &format!("skipped task {id}: interrupted more than 24 h ago"))),
            Err(error) => note(&app, &format!("could not list skipped tasks: {error}")),
        }
        let mut done = HashSet::new();
        for round in 1..=ROUNDS {
            let state = app.state::<AppState>();
            let found = match state.store.lock() {
                Ok(store) => Ok((interrupted(&store, since, &planned), interrupted_teams(&store, since))),
                Err(_) => Err("the store is unavailable".to_string()),
            };
            let (solo, teams) = match found {
                Ok(found) => found,
                Err(error) => {
                    note(&app, &format!("round {round}: could not list tasks to resume: {error}"));
                    tokio::time::sleep(RETRY).await;
                    continue;
                }
            };
            let mut failed = false;
            let solo = solo.unwrap_or_else(|error| {
                note(&app, &format!("round {round}: could not list tasks to resume: {error}"));
                failed = true;
                Vec::new()
            });
            let teams = teams.unwrap_or_else(|error| {
                note(&app, &format!("round {round}: could not list teams to resume: {error}"));
                failed = true;
                Vec::new()
            });
            if round == 1 {
                note(&app, &format!("startup: {} tasks and {} teams to resume", solo.len(), teams.len()));
            }
            for id in solo {
                if done.contains(&id) {
                    continue;
                }
                let decision = state.store.lock().map_err(|_| "store unavailable".to_string()).and_then(|db| next(&db,&id));
                match decision {
                    Ok(Next::Continue) => {
                        let result = crate::send_prompt(app.clone(), state.clone(), id.clone(), PROMPT.into(), None, crate::turn_origin::Origin::Unattended).await;
                        failed |= outcome(&app, round, &id, "task", result, &mut done);
                        continue;
                    }
                    Ok(Next::Recover(ticket)) => {
                        if ticket.network() {
                            let _ = app.emit("recovery-waiting", serde_json::json!({ "sessionId": id, "recovering": ticket.cancellable_for() }));
                        }
                        launch(app.clone(),id.clone(),ticket);
                        done.insert(id);
                    }
                    other => if let Some((line, settled)) = unresolved(&id,&other) {
                        note(&app,&line);
                        if settled { done.insert(id); } else { failed = true; }
                    }
                }
            }
            for id in teams {
                if done.contains(&id) {
                    continue;
                }
                let result = crate::architect::architect_control(app.clone(), state.clone(), id.clone(), "resume".into()).await.map(|_| ());
                failed |= outcome(&app, round, &id, "team", result, &mut done);
            }
            if !failed {
                break;
            }
            tokio::time::sleep(RETRY).await;
        }
    });
}

fn outcome(app: &tauri::AppHandle, round: usize, id: &str, kind: &str, result: crate::Result<()>, done: &mut HashSet<String>) -> bool {
    match result {
        Ok(()) => {
            note(app, &format!("round {round}: resumed {kind} {id}"));
            done.insert(id.to_string());
            false
        }
        Err(error) => {
            note(app, &format!("round {round}: could not resume {kind} {id}: {error}"));
            true
        }
    }
}

const ELIGIBLE: &str = "status='interrupted' AND archived=0 AND draft=0 AND remote_device IS NULL
    AND id NOT IN (SELECT session_id FROM bot_threads) AND id NOT IN (SELECT session_id FROM bot_tasks)";

pub(crate) fn interrupted(store: &crate::storage::Store, since: i64, planned: &[String]) -> crate::Result<Vec<String>> {
    let mut statement = store
        .db
        .prepare(&format!("SELECT id FROM sessions WHERE {ELIGIBLE} AND restart_interrupted=1 AND updated_at>=?1 ORDER BY updated_at"))
        .map_err(|error| error.to_string())?;
    let mut ids = statement
        .query_map([since], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    for id in planned {
        let eligible: bool = store
            .db
            .query_row(&format!("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND {ELIGIBLE} AND updated_at>=?2)"), rusqlite::params![id, since], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        if eligible && !ids.contains(id) {
            ids.push(id.clone());
        }
    }
    if recorded(store)? {
        let mut errors = store.db.prepare("SELECT sid FROM turn_recovery JOIN sessions ON id=sid
            WHERE status='error' AND phase IN ('memory','disconnect','exit','network')
            AND stamp>=?1").map_err(|e|e.to_string())?;
        for sid in errors.query_map([since], |r| r.get::<_,String>(0)).map_err(|e|e.to_string())? {
            let sid = sid.map_err(|e|e.to_string())?;
            if !ids.contains(&sid) { ids.push(sid); }
        };
    }
    let mut solo = Vec::new();
    for id in ids {
        if crate::architect::load(store, &id)?.is_none() && crate::architect::parent_of(store, &id)?.is_none() {
            solo.push(id);
        }
    }
    Ok(solo)
}

fn skipped(store: &crate::storage::Store, since: i64) -> crate::Result<Vec<String>> {
    let mut statement = store
        .db
        .prepare(&format!("SELECT id FROM sessions WHERE {ELIGIBLE} AND restart_interrupted=1 AND updated_at<?1 AND updated_at>=?2
             AND id NOT IN (SELECT session_id FROM architect_workers) AND id NOT IN (SELECT session_id FROM architect_team_meta) ORDER BY updated_at"))
        .map_err(|error| error.to_string())?;
    let ids = statement
        .query_map([since, since - SKIPPED_MS], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>();
    ids.map_err(|error| error.to_string())
}

pub(crate) fn interrupted_teams(store: &crate::storage::Store, since: i64) -> crate::Result<Vec<String>> {
    let mut statement = store
        .db
        .prepare(
            "SELECT t.session_id FROM architect_team_meta t JOIN sessions s ON s.id=t.session_id
             WHERE t.status='interrupted' AND s.archived=0 AND s.remote_device IS NULL
               AND s.id NOT IN (SELECT session_id FROM bot_threads) AND s.id NOT IN (SELECT session_id FROM bot_tasks)
               AND EXISTS(SELECT 1 FROM sessions x WHERE (x.id=t.session_id OR x.id IN (SELECT session_id FROM architect_workers WHERE parent_session_id=t.session_id))
                          AND x.status='interrupted' AND x.restart_interrupted=1 AND x.updated_at>=?1)
             ORDER BY s.updated_at",
        )
        .map_err(|error| error.to_string())?;
    let ids = statement
        .query_map([since], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>();
    ids.map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "auto_resume_tests.rs"]
mod tests;
