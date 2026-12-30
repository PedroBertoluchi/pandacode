use std::future::Future;
use std::time::Duration;
use tokio::{sync::Mutex, time::{sleep, sleep_until, timeout, Instant}};

pub(super) const SPACING: Duration = Duration::from_secs(15);
const CHECK: Duration = Duration::from_secs(15);
const FRESH: Duration = Duration::from_secs(10);
const PROBE: Duration = Duration::from_secs(5);
const MAX_REFUSALS: u32 = 40;

pub(super) static GATE: Gate = Gate::new();
static PROBED: Mutex<Vec<(&'static str, Instant, bool)>> = Mutex::const_new(Vec::new());

pub(super) struct Gate(Mutex<Option<Instant>>);

impl Gate {
    pub(super) const fn new() -> Self {
        Self(Mutex::const_new(None))
    }

    async fn pass<F: Future<Output = Step>>(&self, start: impl FnOnce() -> F) -> Step {
        let mut last = self.0.lock().await;
        if let Some(last) = *last {
            sleep_until(last + SPACING).await;
        }
        let step = start().await;
        if step == Step::Started {
            *last = Some(Instant::now());
        }
        step
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Step {
    Started,
    Refused,
    Offline,
    Gone,
}

pub(super) async fn resume<O: Future<Output = bool>, S: Future<Output = bool>>(
    gate: &Gate,
    current: impl Fn() -> bool,
    online: impl Fn() -> O,
    start: impl Fn() -> S,
) -> Step {
    let mut refusals = 0;
    loop {
        if !current() {
            return Step::Gone;
        }
        if online().await {
            let step = gate.pass(|| async {
                if !current() {
                    Step::Gone
                } else if !online().await {
                    Step::Offline
                } else if start().await {
                    Step::Started
                } else {
                    Step::Refused
                }
            }).await;
            match step {
                Step::Started | Step::Gone => return step,
                Step::Refused => refusals += 1,
                Step::Offline => {}
            }
            if refusals == MAX_REFUSALS {
                return Step::Refused;
            }
        }
        sleep(CHECK).await;
    }
}

fn address(provider: &str) -> &'static str {
    match provider {
        "claude" => "https://api.anthropic.com/",
        "codex" => "https://chatgpt.com/",
        _ => "https://github.com/",
    }
}

pub(super) async fn online(provider: &str) -> bool {
    let address = address(provider);
    let mut probed = PROBED.lock().await;
    if let Some((_, _, up)) = probed.iter().find(|(known, at, _)| *known == address && at.elapsed() < FRESH) {
        return *up;
    }
    let up = match crate::agent_usage::http_client() {
        Ok(client) => timeout(PROBE, client.head(address).send()).await.is_ok_and(|reply| reply.is_ok()),
        Err(_) => false,
    };
    probed.retain(|(known, _, _)| *known != address);
    probed.push((address, Instant::now(), up));
    up
}
