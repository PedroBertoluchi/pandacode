use crate::AppState;
use std::time::Duration;
use tauri::Manager;

pub(crate) const PROMPT: &str = "PandaCode restarted in the middle of this turn (update or recovery). Continue where you left off.";
const RECENT_MS: i64 = 6 * 60 * 60 * 1000;
const SETTLE: Duration = Duration::from_secs(10);

pub(crate) fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SETTLE).await;
        let state = app.state::<AppState>();
        let ids = match state.store.lock() {
            Ok(store) => interrupted(&store, crate::storage::now() - RECENT_MS),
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

pub(crate) fn interrupted(store: &crate::storage::Store, since: i64) -> crate::Result<Vec<String>> {
    let mut statement = store
        .db
        .prepare(
            "SELECT id FROM sessions WHERE status='interrupted' AND restart_interrupted=1 AND archived=0 AND draft=0
             AND remote_device IS NULL AND updated_at>=?1 ORDER BY updated_at",
        )
        .map_err(|error| error.to_string())?;
    let ids = statement
        .query_map([since], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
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
    fn only_recent_tasks_the_restart_interrupted_are_resumed() {
        let path = std::env::temp_dir().join(format!("pandacode-auto-resume-{}.sqlite3", uuid::Uuid::new_v4()));
        let ids: Vec<String> = {
            let store = crate::storage::Store::open(&path).unwrap();
            let project = store.add_project(&std::env::temp_dir()).unwrap();
            let ids: Vec<String> = (0..4).map(|_| store.create_session(&project.id, "claude", "sonnet", "auto").unwrap().id).collect();
            store.db.execute("UPDATE sessions SET status='running',draft=0,updated_at=?1", [crate::storage::now()]).unwrap();
            store.db.execute("UPDATE sessions SET stop_requested=1 WHERE id=?1", [&ids[1]]).unwrap();
            store.db.execute("UPDATE sessions SET updated_at=0 WHERE id=?1", [&ids[2]]).unwrap();
            store.db.execute("UPDATE sessions SET status='idle' WHERE id=?1", [&ids[3]]).unwrap();
            ids
        };
        let store = crate::storage::Store::open(&path).unwrap();
        assert_eq!(super::interrupted(&store, crate::storage::now() - 60_000).unwrap(), vec![ids[0].clone()]);
        drop(store);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }
}
