use crate::AppState;
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

pub(crate) const PROMPT: &str = "PandaCode restarted in the middle of this turn (update or recovery). Continue where you left off.";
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
            let solo = solo.unwrap_or_else(|error| {
                note(&app, &format!("round {round}: could not list tasks to resume: {error}"));
                Vec::new()
            });
            let teams = teams.unwrap_or_else(|error| {
                note(&app, &format!("round {round}: could not list teams to resume: {error}"));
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
                let result = crate::send_prompt(app.clone(), state.clone(), id.clone(), PROMPT.into(), None, crate::turn_origin::Origin::Unattended).await;
                failed |= outcome(&app, round, &id, "task", result, &mut done);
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
