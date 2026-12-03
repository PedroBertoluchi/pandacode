use crate::AppState;
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicU8, Ordering::SeqCst};
use std::sync::Arc;
use std::time::Duration;
use tauri::Manager;

const PROBE_EVERY: Duration = Duration::from_secs(5);
const GRACE: Duration = Duration::from_secs(90);
pub(crate) const STUCK_MS: i64 = 45_000;
const CDB: &str = r"C:\Program Files (x86)\Windows Kits\10\Debuggers\x64\cdb.exe";

pub(crate) fn watch(app: tauri::AppHandle) {
    let since = Arc::new(AtomicI64::new(0));
    let phase = Arc::new(AtomicU8::new(0));
    let (probe_since, probe_phase, probe_app) = (since.clone(), phase.clone(), app.clone());
    let _ = std::thread::Builder::new().name("lock-probe".into()).spawn(move || {
        std::thread::sleep(GRACE);
        let state = probe_app.state::<AppState>();
        loop {
            probe_since.store(crate::storage::now(), SeqCst);
            probe_phase.store(1, SeqCst);
            drop(state.store.lock());
            probe_since.store(crate::storage::now(), SeqCst);
            probe_phase.store(2, SeqCst);
            drop(crate::run_requests::lock_agents(&state.agents));
            probe_phase.store(0, SeqCst);
            std::thread::sleep(PROBE_EVERY);
        }
    });
    let _ = std::thread::Builder::new().name("lock-watchdog".into()).spawn(move || loop {
        std::thread::sleep(PROBE_EVERY);
        let lock = stuck_lock(phase.load(SeqCst), since.load(SeqCst), crate::storage::now());
        if let Some(lock) = lock {
            report(&app, lock, crate::storage::now() - since.load(SeqCst));
            std::process::abort();
        }
    });
}

pub(crate) fn stuck_lock(phase: u8, since: i64, now: i64) -> Option<&'static str> {
    let lock = match phase {
        1 => "store",
        2 => "agents",
        _ => return None,
    };
    (now - since >= STUCK_MS).then_some(lock)
}

fn report(app: &tauri::AppHandle, lock: &str, waited: i64) {
    let Ok(dir) = app.path().app_data_dir().map(|dir| dir.join("hang-reports")) else { return };
    let _ = std::fs::create_dir_all(&dir);
    let base = dir.join(format!("hang-{}", crate::storage::now()));
    let note = format!("The {lock} lock was not acquired for {} s; PandaCode {} aborted so the crash guard restarts it.\n", waited / 1000, env!("CARGO_PKG_VERSION"));
    let _ = std::fs::write(base.with_extension("txt"), note);
    if cfg!(windows) && Path::new(CDB).exists() {
        let script = format!(
            ".logopen \"{}\"; .symopt+0x40; ~*k 80; .dump /m \"{}\"; .logclose; qd",
            base.with_extension("stacks.txt").display(),
            base.with_extension("dmp").display()
        );
        let mut command = std::process::Command::new(CDB);
        command.args(["-pv", "-p", &std::process::id().to_string(), "-c", &script]);
        let _ = crate::workspace::run_process(command, "cdb", 64 * 1024, Duration::from_secs(90));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_lock_waited_on_past_the_limit_counts_as_stuck() {
        assert_eq!(stuck_lock(0, 0, i64::MAX), None);
        assert_eq!(stuck_lock(1, 1_000, 1_000 + STUCK_MS - 1), None);
        assert_eq!(stuck_lock(1, 1_000, 1_000 + STUCK_MS), Some("store"));
        assert_eq!(stuck_lock(2, 1_000, 1_000 + STUCK_MS), Some("agents"));
    }
}
