use crate::AppState;
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

use crate::{storage::{now, Store}, providers::{diagnostics, failure::{classify, FailureClass}, RunConfig}};
use rusqlite::{params, OptionalExtension};
use std::sync::{Mutex, atomic::{AtomicBool, Ordering}};
use tauri::Emitter;

const PROMPT: &str = "PandaCode restarted in the middle of this turn (update or recovery). Continue where you left off.";

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS turn_recovery(
    sid TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    turn INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    provider TEXT NOT NULL, model TEXT NOT NULL, mode TEXT NOT NULL, project TEXT NOT NULL,
    resume TEXT, phase TEXT NOT NULL, attempts INTEGER NOT NULL, stamp INTEGER NOT NULL)";

pub(super) fn begin(store: &Store, config: &RunConfig, turn: i64, plain: bool) {
    let sid = &config.session_id;
    let eligible = plain && config.auto_retry && config.goal.is_none() && config.install_lock.is_none()
        && config.skill.is_none() && config.images.is_empty()
        && matches!(config.provider.as_str(), "codex" | "claude")
        && crate::slash_commands::split_command(config.prompt.trim()).is_none();
    let result = if eligible {
        store.db.execute("INSERT OR REPLACE INTO turn_recovery
            SELECT id,?2,provider,model,mode,project_id,NULL,'starting',0,?3 FROM sessions WHERE id=?1",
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
            let sql = if unsafe_event {
                "DELETE FROM turn_recovery WHERE sid=?1 AND turn=?2 AND phase<>'held'"
            } else {
                "UPDATE turn_recovery SET phase='active',resume=(SELECT resume_id FROM sessions WHERE id=?1)
                 WHERE sid=?1 AND turn=?2 AND phase='starting'"
            };
            if db.db.execute(sql, params![event.session_id,self.turn]).is_err() {
                eprintln!("Could not update turn recovery.");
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
}

fn pending(store: &Store, sid: &str) -> crate::Result<Option<Ticket>> {
    store.db.query_row("SELECT r.turn,(SELECT max(id) FROM messages WHERE session_id=s.id),
        r.attempts,r.phase,r.stamp,r.provider FROM sessions s JOIN turn_recovery r ON r.sid=s.id
        WHERE s.id=?1 AND s.provider=r.provider AND s.model=r.model AND s.mode=r.mode AND s.project_id=r.project
        AND s.resume_id=r.resume AND length(trim(r.resume))>0
        AND s.stop_requested=0 AND s.archived=0 AND s.draft=0 AND s.task_stage<>'completed'
        AND s.remote_device IS NULL AND s.cloud IS NULL AND s.goal_state IS NULL AND s.limited_at IS NULL
        AND s.pandaos_install_locked=0 AND r.attempts<2 AND r.stamp>=?2
        AND s.status='error' AND r.phase IN ('memory','disconnect','exit')
        AND EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND id=r.turn AND role='user')
        AND NOT EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND id>r.turn AND role NOT IN ('assistant','thinking','changes','error','system'))
        AND NOT EXISTS(SELECT 1 FROM queued_messages WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM running_tools WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM running_subagents WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM bot_threads WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM bot_tasks WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM architect_workers WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM architect_team_meta WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM machine_threads WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM task_schedule_runs WHERE session_id=?1 AND at>=(SELECT created_at FROM messages WHERE id=r.turn))",
        params![sid,now()-RECENT_MS], |r| Ok(Ticket { turn:r.get(0)?,last:r.get(1)?,attempts:r.get(2)?,phase:r.get(3)?,stamp:r.get(4)?,provider:r.get(5)? }))
        .optional().map_err(|e|e.to_string())
}

#[derive(Debug, PartialEq, Eq)]
enum Next {
    Recover(Ticket),
    Continue,
    Manual,
}

fn next(store: &Store, sid: &str) -> crate::Result<Next> {
    if let Some(ticket) = pending(store, sid)? {
        return Ok(Next::Recover(ticket));
    }
    let continues: bool = store.db.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND status='interrupted'
        AND stop_requested=0 AND limited_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM queued_messages WHERE session_id=?1)
        AND NOT EXISTS(SELECT 1 FROM turn_recovery WHERE sid=?1 AND phase='held'))", [sid], |r| r.get(0))
        .map_err(|e|e.to_string())?;
    Ok(if continues { Next::Continue } else { Next::Manual })
}

pub(crate) fn hold_waiting(db: &rusqlite::Connection) -> crate::Result<()> {
    db.execute("INSERT OR REPLACE INTO turn_recovery
        SELECT s.id,max(m.id),coalesce(s.provider,''),coalesce(s.model,''),coalesce(s.mode,''),coalesce(s.project_id,''),NULL,'held',0,0
        FROM sessions s JOIN messages m ON m.session_id=s.id AND m.role='user'
        WHERE s.status='waiting' GROUP BY s.id", []).map(|_|()).map_err(|e|e.to_string())
}

fn reason(provider: &str, error: &str) -> &'static str {
    match classify(provider,error) {
        FailureClass::Auth => "auth",
        FailureClass::Limit => "limit",
        _ if error == diagnostics::MEMORY => "memory",
        _ if error == diagnostics::EXIT => "exit",
        _ if diagnostics::disconnected(error) && !diagnostics::blocked(error) => "disconnect",
        _ => "other",
    }
}

pub(super) fn failed(app: &tauri::AppHandle, db: &Store, sid: &str, turn: i64, error: &str, safe: bool) -> Option<Ticket> {
    let cause = reason(&db.session(sid).ok()?.provider,error);
    let ticket = if safe && matches!(cause,"exit" | "memory" | "disconnect") {
        stage(db,sid,turn,cause).unwrap_or_else(|_| { note(app,"could not save recovery state"); None })
    } else { None };
    note(app,&format!("turn={turn} failure={cause} retry={}", ticket.is_some()));
    ticket
}

fn stage(db: &Store, sid: &str, turn: i64, cause: &str) -> crate::Result<Option<Ticket>> {
    let n=db.db.execute("UPDATE turn_recovery SET phase=?3,stamp=?4 WHERE sid=?1 AND turn=?2 AND phase='active'",
            params![sid,turn,cause,now()]).map_err(|e|e.to_string())?;
    if n==1 { pending(db,sid) } else { Ok(None) }
}

pub(super) fn claim(store: &Store, sid: &str, ticket: &Ticket) -> crate::Result<()> {
    if pending(store,sid)?.as_ref()!=Some(ticket) {
        return Err("The interrupted turn changed.".into());
    }
    let updated = store.db.execute("UPDATE turn_recovery SET attempts=attempts+1,phase='starting',stamp=?2 WHERE sid=?1",
        params![sid,now()]).map_err(|e|e.to_string())?;
    if updated != 1 { return Err("Recovery was cancelled.".into()); }
    let cause = match ticket.phase.as_str() {
        "memory" => "The agent ran out of memory",
        "disconnect" => "The connection was interrupted",
        _ => "The agent exited unexpectedly",
    };
    store.message(sid,"system",&format!("{cause}. Resuming the saved conversation (attempt {} of 2).",ticket.attempts+1))
}

pub(super) fn launch(app: tauri::AppHandle, sid: String, ticket: Ticket) {
    tauri::async_runtime::spawn(async move {
        let delay = if ticket.attempts==0 { 5_000 } else { 30_000 };
        let wait = (ticket.stamp.saturating_add(delay)-now()).clamp(0,delay);
        tokio::time::sleep(Duration::from_millis(wait as u64)).await;
        let turn = ticket.turn;
        let retry = crate::RetryTurn {
            message_id:turn, error_id:ticket.last, expected_provider:ticket.provider.clone(), text:String::new(),
            prompt:"Continue the interrupted turn from the saved conversation. Check what is already done. Never repeat external actions. If an outcome is uncertain, stop and ask.".into(),
            resume:true, reserve:None, recovery:Some(ticket),
        };
        let result = crate::launch_operation_admitted(app.clone(), app.state::<AppState>(), sid, None, None,
            crate::OperationAdmission { expected_project:None,goal:None,team:None,cloud_attach:false,kind:None,command:None,
                retry:Some(retry),origin:crate::turn_origin::Origin::Unattended }).await;
        note(&app,&format!("turn={turn} resumed={}",result.is_ok()));
        if result.is_ok() { let _ = app.emit("sessions-changed", ()); }
    });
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
    if std::fs::write(&path, serde_json::to_vec(ids).unwrap_or_default()).is_err() {
        note(app, "could not remember the tasks to resume");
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
            Err(_) => note(&app, "could not list skipped tasks"),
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
            let solo = solo.unwrap_or_else(|_| {
                note(&app, &format!("round {round}: could not list tasks to resume"));
                Vec::new()
            });
            let teams = teams.unwrap_or_else(|_| {
                note(&app, &format!("round {round}: could not list teams to resume"));
                Vec::new()
            });
            if round == 1 {
                note(&app, &format!("startup: {} tasks and {} teams to resume", solo.len(), teams.len()));
            }
            let mut failed = false;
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
                    Ok(Next::Recover(ticket)) => launch(app.clone(),id.clone(),ticket),
                    Ok(Next::Manual) => note(&app,"interrupted task requires manual review"),
                    Err(_) => note(&app,"could not verify interrupted task"),
                }
                done.insert(id);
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
        Err(_) => {
            note(app, &format!("round {round}: could not resume {kind} {id}"));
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
    let mut errors = store.db.prepare("SELECT sid FROM turn_recovery JOIN sessions ON id=sid
        WHERE status='error' AND phase IN ('memory','disconnect','exit')
        AND stamp>=?1").map_err(|e|e.to_string())?;
    for sid in errors.query_map([since], |r| r.get::<_,String>(0)).map_err(|e|e.to_string())? {
        let sid = sid.map_err(|e|e.to_string())?;
        if !ids.contains(&sid) { ids.push(sid); }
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
mod tests {
    use super::*;

    fn active(path: &Path) -> (Store, String, i64) {
        let store = Store::open(path).unwrap();
        let project = store.add_project(&std::env::temp_dir()).unwrap();
        let sid = store.create_session(&project.id, "codex", "gpt-5", "ask").unwrap().id;
        let turn = store.begin_task_turn(&sid, "Investigate").unwrap();
        store.db.execute("UPDATE sessions SET resume_id='original' WHERE id=?1", [&sid]).unwrap();
        let mut config = crate::task_run_config(store.session(&sid).unwrap(),std::env::temp_dir(),false);
        config.auto_retry = true;
        config.prompt = "Investigate".into();
        begin(&store,&config,turn,true);
        let db = Mutex::new(store);
        Activity::new(turn).observe(&db,&crate::event(&sid,"text","partial"));
        let store = db.into_inner().unwrap();
        store.message(&sid,"assistant","partial").unwrap();
        (store,sid,turn)
    }

    fn failure() -> (Store,String,Ticket) {
        let (db,sid,turn) = active(Path::new(":memory:"));
        db.message(&sid,"error",diagnostics::MEMORY).unwrap();
        db.finish_task_turn(&sid,false,false).unwrap();
        let ticket = stage(&db,&sid,turn,"memory").unwrap().unwrap();
        (db,sid,ticket)
    }

    fn observe(store: Store, sid: &str, turn: i64, kind: &str) -> Store {
        let db = Mutex::new(store);
        Activity::new(turn).observe(&db,&crate::event(sid,kind,""));
        db.into_inner().unwrap()
    }

    fn file() -> PathBuf {
        std::env::temp_dir().join(format!("recovery-{}.sqlite3", uuid::Uuid::new_v4()))
    }

    #[test]
    fn restart_continues_a_turn_that_used_a_tool_only_once() {
        let path = file();
        let (store,sid,turn) = active(&path);
        drop(observe(store,&sid,turn,"tool"));
        let db = Store::open(&path).unwrap();
        assert_eq!(interrupted(&db,now()-RECENT_MS,&[]).unwrap(),vec![sid.clone()]);
        assert_eq!(next(&db,&sid).unwrap(),Next::Continue);
        db.begin_task_turn(&sid,PROMPT).unwrap();
        assert!(interrupted(&db,now()-RECENT_MS,&[]).unwrap().is_empty());
        assert_eq!(next(&db,&sid).unwrap(),Next::Manual);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn restart_without_tool_activity_uses_the_same_single_path() {
        let path = file();
        let (store,sid,_) = active(&path);
        drop(store);
        let db = Store::open(&path).unwrap();
        assert!(pending(&db,&sid).unwrap().is_none());
        assert_eq!(next(&db,&sid).unwrap(),Next::Continue);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn crash_with_the_app_open_after_a_tool_waits_for_review() {
        let (store,sid,turn) = active(Path::new(":memory:"));
        let db = observe(store,&sid,turn,"tool");
        db.message(&sid,"error",diagnostics::MEMORY).unwrap();
        db.finish_task_turn(&sid,false,false).unwrap();
        assert!(stage(&db,&sid,turn,"memory").unwrap().is_none());
        assert_eq!(next(&db,&sid).unwrap(),Next::Manual);
        assert!(interrupted(&db,now()-RECENT_MS,&[]).unwrap().is_empty());
    }

    #[test]
    fn restart_leaves_stopped_waiting_limited_and_queued_tasks_alone() {
        for change in ["stop","waiting","answered_by_shutdown","limited","queue","message"] {
            let path = file();
            let (mut store,sid,turn) = active(&path);
            match change {
                "stop" => store.request_stop(&sid).unwrap(),
                "waiting" => store.status(&sid,"waiting").unwrap(),
                "answered_by_shutdown" => {
                    store.status(&sid,"waiting").unwrap();
                    hold_waiting(&store.db).unwrap();
                    store.status(&sid,"running").unwrap();
                    store = observe(store,&sid,turn,"approval_cancelled");
                }
                "limited" => store.db.execute_batch("UPDATE sessions SET limited_at=1").unwrap(),
                "queue" => { crate::message_queue::add(&store,&sid,"new",&serde_json::json!([])).unwrap(); }
                _ => {}
            }
            drop(store);
            let db = Store::open(&path).unwrap();
            if change=="message" { db.begin_task_turn(&sid,"new").unwrap(); }
            assert_eq!(next(&db,&sid).unwrap(),Next::Manual,"{change}");
            drop(db);
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn stop_message_queue_and_changed_identity_cancel_backoff() {
        for change in ["stop","message","queue","session","mode","limited","approval","tool","subagent","input_request","steer"] {
            let (db,sid,ticket) = failure();
            match change {
                "stop" => db.request_stop(&sid).unwrap(),
                "message" => db.message(&sid,"user","new").unwrap(),
                "queue" => { crate::message_queue::add(&db,&sid,"new",&serde_json::json!([])).unwrap(); }
                "session" => db.db.execute_batch("UPDATE sessions SET resume_id='changed'").unwrap(),
                "mode" => db.db.execute_batch("UPDATE sessions SET mode='full'").unwrap(),
                "limited" => db.db.execute_batch("UPDATE sessions SET limited_at=1").unwrap(),
                kind => {
                    let store = Mutex::new(db);
                    Activity::new(ticket.turn).observe(&store,&crate::event(&sid,kind,""));
                    assert!(pending(&store.lock().unwrap(),&sid).unwrap().is_none(),"{change}");
                    continue;
                }
            }
            assert!(claim(&db,&sid,&ticket).is_err(),"{change}");
            assert!(pending(&db,&sid).unwrap().is_none(),"{change}");
        }
    }

    #[test]
    fn failed_retry_is_durable_and_bounded_across_restarts() {
        let path = std::env::temp_dir().join(format!("recovery-{}.sqlite3", uuid::Uuid::new_v4()));
        let (mut db,sid,turn) = active(&path);
        for attempts in 0..=2 {
            db.message(&sid,"error",diagnostics::MEMORY).unwrap();
            db.finish_task_turn(&sid,false,false).unwrap();
            let before = stage(&db,&sid,turn,"memory").unwrap();
            drop(db);
            db=Store::open(&path).unwrap();
            assert_eq!(pending(&db,&sid).unwrap(),before);
            if attempts==2 { assert!(before.is_none()); break; }
            let ticket = before.unwrap();
            assert_eq!(ticket.attempts,attempts);
            claim(&db,&sid,&ticket).unwrap();
            db.retry_task_turn(&sid,turn).unwrap();
            let store = Mutex::new(db);
            Activity::new(turn).observe(&store,&crate::event(&sid,"text","partial"));
            db=store.into_inner().unwrap();
        }
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn planned_restart_survives_internal_stop_but_not_user_stop() {
        let (db,sid,_) = active(Path::new(":memory:"));
        db.db.execute_batch("UPDATE sessions SET status='interrupted'").unwrap();
        assert_eq!(interrupted(&db,now()-RECENT_MS,std::slice::from_ref(&sid)).unwrap(),vec![sid.clone()]);
        assert_eq!(next(&db,&sid).unwrap(),Next::Continue);
        db.request_stop(&sid).unwrap();
        assert_eq!(next(&db,&sid).unwrap(),Next::Manual);
    }

    #[test]
    fn only_recognized_failures_can_resume() {
        for (error,category) in [(diagnostics::MEMORY,"memory"),(diagnostics::EXIT,"exit"),
            ("connection reset by peer","disconnect"),("connection reset by peer: usage limit","limit"),
            ("stream disconnected before completion","disconnect"), ("connection reset by peer: permission denied","other"),
            ("stream was interrupted: requires authentication","auth"),("cancelled","other"),("blocked","other")] {
            assert_eq!(reason("codex",error),category);
        }
    }

    #[test]
    fn resumes_recent_restart_interrupted_and_planned_tasks_but_never_stopped_old_or_bot_tasks() {
        let path = std::env::temp_dir().join(format!("pandacode-auto-resume-{}.sqlite3", uuid::Uuid::new_v4()));
        let ids: Vec<String> = {
            let store = crate::storage::Store::open(&path).unwrap();
            let project = store.add_project(&std::env::temp_dir()).unwrap();
            let ids: Vec<String> = (0..6).map(|_| store.create_session(&project.id, "claude", "sonnet", "auto").unwrap().id).collect();
            store.db.execute("UPDATE sessions SET status='running',draft=0,updated_at=?1", [crate::storage::now()]).unwrap();
            store.db.execute("UPDATE sessions SET stop_requested=1 WHERE id=?1", [&ids[1]]).unwrap();
            store.db.execute("UPDATE sessions SET updated_at=0 WHERE id=?1", [&ids[2]]).unwrap();
            store.db.execute("UPDATE sessions SET status='idle' WHERE id=?1", [&ids[3]]).unwrap();
            store.db.execute("INSERT INTO bots(id) VALUES('bot')", []).ok();
            store.db.execute("PRAGMA foreign_keys=OFF", []).unwrap();
            store.db.execute("INSERT INTO bot_tasks(session_id,bot_id) VALUES(?1,'bot')", [&ids[4]]).unwrap();
            ids
        };
        let store = crate::storage::Store::open(&path).unwrap();
        store.db.execute("UPDATE sessions SET restart_interrupted=0 WHERE id=?1", [&ids[5]]).unwrap();
        let since = crate::storage::now() - 60_000;
        assert_eq!(super::interrupted(&store, since, &[]).unwrap(), vec![ids[0].clone()]);
        let planned = [ids[5].clone(), ids[4].clone(), ids[3].clone(), ids[0].clone()];
        assert_eq!(super::interrupted(&store, since, &planned).unwrap(), vec![ids[0].clone(), ids[5].clone()]);
        drop(store);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn a_crash_overnight_still_resumes_but_a_day_old_one_is_only_logged() {
        let store = crate::storage::Store::open(std::path::Path::new(":memory:")).unwrap();
        let project = store.add_project(&std::env::temp_dir()).unwrap();
        let ids: Vec<String> = (0..4).map(|_| store.create_session(&project.id, "claude", "sonnet", "auto").unwrap().id).collect();
        store.db.execute("PRAGMA foreign_keys=OFF", []).unwrap();
        store.db.execute("INSERT INTO architect_workers(parent_session_id,worker_id,session_id) VALUES('lead','w',?1)", [&ids[3]]).unwrap();
        let now = crate::storage::now();
        let hour = 60 * 60 * 1000;
        store.db.execute("UPDATE sessions SET draft=0,status='interrupted',restart_interrupted=1", []).unwrap();
        for (id, age) in [(&ids[0], 10 * hour), (&ids[1], 25 * hour), (&ids[2], 9 * 24 * hour), (&ids[3], 25 * hour)] {
            store.db.execute("UPDATE sessions SET updated_at=?2 WHERE id=?1", rusqlite::params![id, now - age]).unwrap();
        }
        let since = now - super::RECENT_MS;
        assert_eq!(super::interrupted(&store, since, &[]).unwrap(), vec![ids[0].clone()]);
        assert_eq!(super::skipped(&store, since).unwrap(), vec![ids[1].clone()]);
    }

    #[test]
    fn the_planned_list_is_read_once() {
        let path = std::env::temp_dir().join(format!("pandacode-resume-plan-{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&path, br#"["a","b"]"#).unwrap();
        assert_eq!(super::take_planned(&path), vec!["a".to_string(), "b".to_string()]);
        assert!(super::take_planned(&path).is_empty());
    }

    #[test]
    fn resumes_only_teams_a_recent_restart_interrupted() {
        let store = crate::storage::Store::open(std::path::Path::new(":memory:")).unwrap();
        let project = store.add_project(&std::env::temp_dir()).unwrap();
        let ids: Vec<String> = (0..5).map(|_| store.create_session(&project.id, "claude", "sonnet", "auto").unwrap().id).collect();
        let (lead, worker, paused, old, paused_worker) = (&ids[0], &ids[1], &ids[2], &ids[3], &ids[4]);
        let finished = store.create_session(&project.id, "claude", "sonnet", "auto").unwrap().id;
        let finished_worker = store.create_session(&project.id, "claude", "sonnet", "auto").unwrap().id;
        store.db.execute("PRAGMA foreign_keys=OFF", []).unwrap();
        for (id, status) in [(lead, "interrupted"), (paused, "paused"), (old, "interrupted"), (&finished, "completed")] {
            store.db.execute("INSERT INTO architect_teams(session_id,content) VALUES(?1,json_object('status',?2))", [id.as_str(), status]).unwrap();
        }
        for (parent, child) in [(lead, worker), (paused, paused_worker), (&finished, &finished_worker)] {
            store.db.execute("INSERT INTO architect_workers(parent_session_id,worker_id,session_id) VALUES(?1,'w',?2)", [parent, child]).unwrap();
        }
        let now = crate::storage::now();
        store.db.execute("UPDATE sessions SET draft=0,status='interrupted',restart_interrupted=1,updated_at=?1", [now]).unwrap();
        store.db.execute("UPDATE sessions SET updated_at=0 WHERE id=?1", [old]).unwrap();
        store.db.execute("UPDATE sessions SET status='idle',restart_interrupted=0 WHERE id=?1", [&finished]).unwrap();
        assert_eq!(super::interrupted_teams(&store, now - 60_000).unwrap(), vec![lead.clone()]);
        store.db.execute("UPDATE sessions SET restart_interrupted=0 WHERE id IN (?1,?2)", [lead, worker]).unwrap();
        assert!(super::interrupted_teams(&store, now - 60_000).unwrap().is_empty());
        store.db.execute("UPDATE sessions SET status='idle' WHERE id IN (?1,?2,?3)", [lead, paused, old]).unwrap();
        assert!(super::interrupted(&store, now - 60_000, &[]).unwrap().is_empty(), "a worker is never resumed alone, even when its lead finished");
    }
}
