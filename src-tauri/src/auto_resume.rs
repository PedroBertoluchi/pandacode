use crate::AppState;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

pub(crate) const PROMPT: &str = "PandaCode restarted in the middle of this turn (update or recovery). Continue where you left off.";
const RECENT_MS: i64 = 6 * 60 * 60 * 1000;
const SETTLE: Duration = Duration::from_secs(10);
const PLANNED: &str = "resume-after-restart.json";

fn planned_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join(PLANNED))
}

pub(crate) fn remember(app: &tauri::AppHandle, ids: &[String]) {
    let Some(path) = planned_path(app) else { return };
    if let Err(error) = std::fs::write(&path, serde_json::to_vec(ids).unwrap_or_default()) {
        eprintln!("Could not remember the tasks to resume after the restart: {error}");
    }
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
        let state = app.state::<AppState>();
        let ids = match state.store.lock() {
            Ok(store) => interrupted(&store, crate::storage::now() - RECENT_MS, &planned),
            Err(_) => return,
        };
        for id in ids.unwrap_or_else(|error| {
            eprintln!("Could not list tasks to resume after restart: {error}");
            Vec::new()
        }) {
            if let Err(error) = crate::send_prompt(app.clone(), state.clone(), id.clone(), PROMPT.into(), None).await {
                eprintln!("Could not resume task {id} after restart: {error}");
            }
        }
    });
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
    fn the_planned_list_is_read_once() {
        let path = std::env::temp_dir().join(format!("pandacode-resume-plan-{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&path, br#"["a","b"]"#).unwrap();
        assert_eq!(super::take_planned(&path), vec!["a".to_string(), "b".to_string()]);
        assert!(super::take_planned(&path).is_empty());
    }
}
