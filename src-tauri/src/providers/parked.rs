//! A Claude turn that ended cleanly leaves its process parked for the same task's next message,
//! instead of closing it. The next turn resumes with `--resume` in a new process otherwise, and Code Mode
//! hands background-task notices to the model inside a Poll result carrying a random nonce that the
//! transcript does not keep: every new process rebuilds that result with another nonce, the prompt
//! prefix differs from the one that was cached, and the cache is written again from there on.
//! A parked process is adopted only when its launch key (`warm`'s, minus the resume id) and the
//! session id still match; anything else, a process that exited, or `MAX_IDLE` of rest (Anthropic's
//! one-hour cache has expired by then, so keeping it alive saves nothing) closes it and the turn
//! resumes cold as before. Output of a new turn while parked (a background task waking Claude)
//! also closes it. Its group stays in the process registry, so app quit kills it.
use super::*;
use std::sync::LazyLock;
use tokio::{process::ChildStdout, sync::oneshot, time::Instant};

pub(super) const MAX_IDLE: Duration = Duration::from_secs(55 * 60);
const CLAIM_WAIT: Duration = Duration::from_secs(2);
const MAX_PENDING: usize = 1 << 20;
pub(super) const MAX_PARKED: usize = 6;

#[cfg(test)]
tokio::task_local! {
    pub(super) static TEST_IDLE: Duration;
    pub(super) static TEST_CAP: (usize, String);
}

type Reclaim = (ChildStdout, Vec<u8>);

pub(super) struct Live {
    pub(super) key: String,
    pub(super) remote_id: String,
    pub(super) child: Child,
    pub(super) group: ProcessGroup,
    pub(super) stdin: ChildStdin,
    pub(super) stdout: ChildStdout,
    pub(super) leftover: Vec<u8>,
    pub(super) stderr: StderrReader,
    pub(super) server: Option<mcp_host::Server>,
    pub(super) init: Value,
}

struct Slot {
    id: u64,
    key: String,
    remote_id: String,
    cwd: PathBuf,
    child: Child,
    group: ProcessGroup,
    stdin: ChildStdin,
    stderr: StderrReader,
    server: Option<mcp_host::Server>,
    init: Value,
    claim: oneshot::Sender<oneshot::Sender<Reclaim>>,
}

/// A slot taken out of the registry whose stdout the watcher still holds.
pub(super) struct Held(Slot);

static SLOTS: LazyLock<Mutex<HashMap<String, Slot>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn slots() -> std::sync::MutexGuard<'static, HashMap<String, Slot>> {
    SLOTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `warm`'s key without the resume id, which moves with every turn.
pub(super) fn parked_key(key: &str) -> Option<String> {
    let mut key: Value = serde_json::from_str(key).ok()?;
    key.as_object_mut()?.remove("resume");
    Some(key.to_string())
}

/// A turn of this launch may leave its process parked, and a later one adopt it.
pub(super) fn eligible(config: &RunConfig) -> bool {
    config.provider == "claude"
        && config.install_lock.is_none()
        && warm::supported(config)
        && warm::adoptable(&config.prompt)
        && !is_worker_run(&config.session_id)
        && !crate::cloud_agents::transport::is_cloud(&config.session_id)
}

/// Whether a parked process of this task already serves `key` (a warm key), so a spare would be
/// a second process for nothing. Another one is closed: the spare takes its place.
pub(super) fn keeps_or_retire(session_id: &str, key: &str, resume: Option<&str>) -> bool {
    let Some(parked) = parked_key(key) else {
        return false;
    };
    let kept = {
        let slots = slots();
        match slots.get(session_id) {
            None => return false,
            Some(slot) => slot.key == parked && Some(slot.remote_id.as_str()) == resume,
        }
    };
    if !kept {
        retire(session_id);
    }
    kept
}

pub(super) fn has(session_id: &str) -> bool {
    slots().contains_key(session_id)
}

/// Past `MAX_PARKED` parked processes, the one parked longest ago. Tests cap only the tasks whose id
/// starts with their scope, since the registry is shared by every test running in parallel.
fn oldest_beyond_cap(slots: &HashMap<String, Slot>) -> Option<String> {
    #[cfg(test)]
    let (cap, scope) = TEST_CAP.try_with(Clone::clone).unwrap_or((usize::MAX, String::new()));
    #[cfg(not(test))]
    let (cap, scope) = (MAX_PARKED, String::new());
    let counted: Vec<(&String, u64)> = slots.iter().filter(|(task, _)| task.starts_with(&scope)).map(|(task, slot)| (task, slot.id)).collect();
    if counted.len() <= cap {
        return None;
    }
    counted.into_iter().min_by_key(|(_, id)| *id).map(|(task, _)| task.clone())
}

/// Parks a finished turn's process. An older one of the same task is closed, and so is the oldest of
/// all once more than `MAX_PARKED` rest, each one holding a Claude process and its memory.
#[allow(clippy::too_many_arguments)]
pub(super) fn park(session_id: &str, cwd: &Path, live: Live) {
    let Live { key, remote_id, child, group, stdin, stdout, leftover, stderr, server, init } = live;
    let key = parked_key(&key).unwrap_or(key);
    let id = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (claim, claim_rx) = oneshot::channel();
    let slot = Slot {
        id,
        key,
        remote_id,
        cwd: cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned()),
        child,
        group,
        stdin,
        stderr,
        server,
        init,
        claim,
    };
    let (old, evicted) = {
        let mut slots = slots();
        let old = slots.insert(session_id.to_owned(), slot);
        let evicted = oldest_beyond_cap(&slots).and_then(|task| slots.remove(&task));
        (old, evicted)
    };
    if let Some(old) = old {
        close(old);
    }
    if let Some(evicted) = evicted {
        eprintln!("Parked Claude agent closed: more than {MAX_PARKED} were parked.");
        close(evicted);
    }
    #[cfg(test)]
    let idle = TEST_IDLE.try_with(|idle| *idle).unwrap_or(MAX_IDLE);
    #[cfg(not(test))]
    let idle = MAX_IDLE;
    tokio::spawn(watch(session_id.to_owned(), id, stdout, leftover, claim_rx, Instant::now() + idle));
}

/// Frames Claude writes after `result` without having started a turn: hook output, UI state.
fn starts_turn(line: &[u8]) -> bool {
    let trimmed = line.iter().position(|b| !b.is_ascii_whitespace()).map_or(&[][..], |i| &line[i..]);
    if !trimmed.starts_with(b"{") {
        return false;
    }
    let Ok(value) = serde_json::from_slice::<Value>(trimmed) else {
        return true;
    };
    match value["type"].as_str().unwrap_or_default() {
        "assistant" | "stream_event" | "user" | "result" | "control_request" => true,
        "system" => value["subtype"] == "init",
        _ => false,
    }
}

async fn watch(
    session_id: String,
    id: u64,
    mut stdout: ChildStdout,
    mut pending: Vec<u8>,
    mut claim: oneshot::Receiver<oneshot::Sender<Reclaim>>,
    deadline: Instant,
) {
    let mut buf = [0u8; 8192];
    let reason = loop {
        while let Some(end) = pending.iter().position(|b| *b == b'\n') {
            if starts_turn(&pending[..end]) {
                break;
            }
            pending.drain(..=end);
        }
        if pending.len() > MAX_PENDING || pending.contains(&b'\n') {
            break "a new turn started while it was parked";
        }
        tokio::select! {
            reply = &mut claim => {
                if let Ok(reply) = reply {
                    let _ = reply.send((stdout, pending));
                }
                return;
            }
            () = tokio::time::sleep_until(deadline) => break "it rested past its limit",
            read = stdout.read(&mut buf) => match read {
                Ok(count) if count > 0 => pending.extend_from_slice(&buf[..count]),
                _ => break "its process exited",
            },
        }
    };
    let slot = {
        let mut slots = slots();
        match slots.get(&session_id) {
            Some(slot) if slot.id == id => slots.remove(&session_id),
            _ => None,
        }
    };
    if let Some(slot) = slot {
        eprintln!("Parked Claude agent closed: {reason}.");
        close(slot);
    }
}

fn close(slot: Slot) {
    let Slot { mut child, group, server, .. } = slot;
    if let Some(server) = server {
        server.stop();
    }
    let _ = child.start_kill();
    drop(group);
    tauri::async_runtime::spawn(async move {
        let _ = child.wait().await;
    });
}

async fn close_and_wait(slot: Slot) {
    let Slot { mut child, mut group, server, .. } = slot;
    if let Some(server) = server {
        server.stop();
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
    release_group(&mut group);
}

/// Closes the task's parked process (its settings changed, it was archived, deleted or stopped).
pub(super) fn retire(session_id: &str) {
    let slot = slots().remove(session_id);
    if let Some(slot) = slot {
        close(slot);
    }
}

pub(super) fn retire_all() {
    let all: Vec<Slot> = slots().drain().map(|(_, slot)| slot).collect();
    for slot in all {
        close(slot);
    }
}

/// Closes and reaps the task's parked process before the caller removes its folder.
pub(super) async fn end(session_id: &str) {
    let slot = slots().remove(session_id);
    if let Some(slot) = slot {
        close_and_wait(slot).await;
    }
}

pub(super) async fn end_in(folder: &Path) {
    let tasks: Vec<String> = slots()
        .iter()
        .filter(|(_, slot)| slot.cwd.starts_with(folder))
        .map(|(task, _)| task.clone())
        .collect();
    for task in tasks {
        end(&task).await;
    }
}

/// The task's parked process for this launch, taken out of the registry, if it still matches. One
/// that does not is closed, and the turn resumes cold.
pub(super) fn reserve(session_id: &str, key: &str, resume: Option<&str>) -> Option<Held> {
    let mut slot = slots().remove(session_id)?;
    let alive = matches!(slot.child.try_wait(), Ok(None));
    let reason = if !alive {
        Some("its process exited".to_owned())
    } else if parked_key(key).as_deref() != Some(slot.key.as_str()) {
        Some(changed(&slot.key, key))
    } else if Some(slot.remote_id.as_str()) != resume {
        Some("the conversation moved to another session".to_owned())
    } else {
        None
    };
    match reason {
        None => Some(Held(slot)),
        Some(reason) => {
            eprintln!("Parked Claude agent not used ({reason}); resuming.");
            close(slot);
            None
        }
    }
}

fn changed(parked: &str, key: &str) -> String {
    let (Ok(Value::Object(parked)), Some(Ok(Value::Object(next)))) =
        (serde_json::from_str::<Value>(parked), parked_key(key).map(|key| serde_json::from_str::<Value>(&key)))
    else {
        return "its launch changed".into();
    };
    let fields: Vec<&str> = next.iter().filter(|(field, value)| parked.get(*field) != Some(value)).map(|(field, _)| field.as_str()).collect();
    format!("changed: {}", fields.join(", "))
}

impl Held {
    /// Takes the stdout back from the watcher. None when the watcher closed the process first.
    pub(super) async fn reclaim(self) -> Option<Live> {
        let Slot { key, remote_id, child, group, stdin, stderr, server, init, claim, .. } = self.0;
        let (reply, answer) = oneshot::channel();
        if claim.send(reply).is_err() {
            return None;
        }
        let (stdout, leftover) = tokio::time::timeout(CLAIM_WAIT, answer).await.ok()?.ok()?;
        Some(Live { key, remote_id, child, group, stdin, stdout, leftover, stderr, server, init })
    }
}
