use super::*;
use tokio::sync::mpsc::unbounded_channel;

const AGENT: &str = r####"const fs = require('fs');
const readline = require('readline');
const [, , beat, log] = process.argv;
setInterval(() => { try { fs.writeFileSync(beat, String(Date.now())); } catch {} }, 40);
fs.appendFileSync(log, 'start ' + process.pid + '\n');
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [], models: [] } } });
    return;
  }
  if (m.type !== 'user') return;
  const text = JSON.stringify(m.message.content);
  fs.appendFileSync(log, 'message ' + text + '\n');
  if (text.includes('hang')) return;
  out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
  out({ type: 'assistant', message: { id: 'm' + Date.now(), role: 'assistant', content: [{ type: 'text', text: 'hello' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', result: 'hello', num_turns: 1, usage: {} });
  setTimeout(() => {
    out({ type: 'system', subtype: 'hook_response', session_id: 'sess-1' });
    if (text.includes('burst')) setTimeout(() => out({ type: 'assistant', message: { id: 'late', role: 'assistant', content: [{ type: 'text', text: 'woke' }] } }), 150);
  }, 100);
}).on('close', () => process.exit(0));
"####;

struct Fixture {
    dir: PathBuf,
    session: String,
}

impl Fixture {
    fn new() -> Option<Self> {
        if std::process::Command::new("node").arg("--version").output().is_err() {
            eprintln!("node is not installed: skipping");
            return None;
        }
        let dir = std::env::temp_dir().join(format!("pandacode-parked-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("agent.js"), AGENT).unwrap();
        let dir = dir.canonicalize().unwrap();
        Some(Self { dir, session: format!("parked-{}", uuid::Uuid::new_v4()) })
    }

    fn config(&self, prompt: &str) -> RunConfig {
        let mut config = tests::config("claude");
        config.session_id = self.session.clone();
        config.cwd = external_path(&self.dir);
        config.prompt = prompt.into();
        config
    }

    fn command(&self) -> Command {
        let mut command = Command::new("node");
        command.arg(self.dir.join("agent.js")).arg(self.dir.join("beat")).arg(self.dir.join("log"));
        command.current_dir(&self.dir);
        command
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.join("log")).unwrap_or_default()
    }

    fn starts(&self) -> usize {
        self.log().lines().filter(|line| line.starts_with("start ")).count()
    }

    fn messages(&self) -> usize {
        self.log().lines().filter(|line| line.starts_with("message ")).count()
    }

    fn pid(&self) -> u32 {
        self.log().lines().find_map(|line| line.strip_prefix("start ")?.parse().ok()).expect("the agent started")
    }

    async fn first_turn(&self, prompt: &str) -> (Result<(), String>, Vec<AgentEvent>) {
        let (_input, rx) = unbounded_channel();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink: Sink = {
            let events = events.clone();
            Arc::new(move |event| events.lock().unwrap().push(event))
        };
        let result = run_launched_process(self.config(prompt), sink, rx, ProcessLaunch::Cold(Box::new(self.command())), Vec::new(), None).await;
        let events = events.lock().unwrap().clone();
        (result, events)
    }

    async fn next_turn(&self, config: RunConfig) -> Option<(Result<(), String>, Vec<AgentEvent>)> {
        let live = adopt_parked(&config, None).await.unwrap()?;
        let (_input, rx) = unbounded_channel();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink: Sink = {
            let events = events.clone();
            Arc::new(move |event| events.lock().unwrap().push(event))
        };
        let result = run_launched_process(config, sink, rx, ProcessLaunch::Live(Box::new(live)), Vec::new(), None).await;
        let events = events.lock().unwrap().clone();
        Some((result, events))
    }

    fn resumed(&self, prompt: &str) -> RunConfig {
        let mut config = self.config(prompt);
        config.resume_id = Some("sess-1".into());
        config
    }

    async fn beating(&self) -> bool {
        let read = || std::fs::read_to_string(self.dir.join("beat")).unwrap_or_default();
        let before = read();
        tokio::time::sleep(Duration::from_millis(400)).await;
        read() != before
    }

    async fn gone(&self) -> bool {
        for _ in 0..40 {
            if !self.beating().await {
                return true;
            }
        }
        false
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        parked::retire(&self.session);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// `retire_parked_agents` closes every parked process of the test binary, so the test that calls it and the
/// one that counts parked processes take turns.
static RETIRE_ALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn said(events: &[AgentEvent]) -> String {
    events.iter().filter(|event| event.kind == "text").map(|event| event.text.as_str()).collect()
}

#[test]
fn a_parked_process_rests_for_55_minutes_at_most() {
    assert_eq!(parked::MAX_IDLE, Duration::from_secs(55 * 60));
}

#[tokio::test]
async fn the_next_message_of_the_same_task_goes_to_the_process_that_is_still_running() {
    let Some(fx) = Fixture::new() else { return };
    let (first, events) = fx.first_turn("one").await;
    first.unwrap();
    assert!(said(&events).contains("hello"));
    assert!(parked::has(&fx.session), "the finished turn leaves its process parked");
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(parked::has(&fx.session), "hook output after the result does not close it");
    let (second, events) = fx.next_turn(fx.resumed("two")).await.expect("the parked process is adopted");
    second.unwrap();
    assert!(said(&events).contains("hello"));
    assert_eq!(fx.starts(), 1, "one process served both messages");
    assert_eq!(fx.messages(), 2);
    assert!(parked::has(&fx.session), "it parks again");
    let (_, events) = fx.next_turn(fx.resumed("three")).await.expect("and is adopted again");
    assert!(said(&events).contains("hello"));
    assert_eq!((fx.starts(), fx.messages()), (1, 3));
}

#[tokio::test]
async fn a_changed_launch_closes_the_parked_process_and_resumes_cold() {
    for change in ["effort", "model", "mode", "folder", "instructions", "session"] {
        let Some(fx) = Fixture::new() else { return };
        fx.first_turn("one").await.0.unwrap();
        assert!(parked::has(&fx.session), "{change}: the first turn parks");
        let mut next = fx.resumed("two");
        match change {
            "effort" => next.reasoning_effort = Some("high".into()),
            "model" => next.model = "opus".into(),
            "mode" => next.mode = "full".into(),
            "folder" => {
                let other = fx.dir.join("other");
                std::fs::create_dir_all(&other).unwrap();
                next.cwd = external_path(&other);
            }
            "instructions" => next.instructions = "Work differently.".into(),
            _ => next.resume_id = Some("another-session".into()),
        }
        assert!(fx.next_turn(next).await.is_none(), "{change} must not adopt the process");
        assert!(!parked::has(&fx.session), "{change}: the old process is closed");
        assert!(fx.gone().await, "{change}: the old process is gone");
    }
}

#[tokio::test]
async fn a_changed_tool_catalog_is_a_changed_launch() {
    let Some(fx) = Fixture::new() else { return };
    fx.first_turn("one").await.0.unwrap();
    assert!(parked::has(&fx.session));
    let tool = json!({"type":"function","name":"pandacode_new_tool","description":"x","inputSchema":{"type":"object","properties":{}}});
    let host = ToolHost { tools: vec![tool], approval_tools: HashSet::new(), handler: Arc::new(|_, args| Box::pin(async move { Ok(args) })) };
    assert!(adopt_parked(&fx.resumed("two"), Some(&host)).await.unwrap().is_none());
    assert!(fx.gone().await);
}

#[tokio::test]
async fn a_process_that_exited_is_never_adopted() {
    let Some(fx) = Fixture::new() else { return };
    fx.first_turn("one").await.0.unwrap();
    assert!(parked::has(&fx.session));
    kill_group(fx.pid());
    assert!(fx.gone().await);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(fx.next_turn(fx.resumed("two")).await.is_none());
    assert!(!parked::has(&fx.session));
}

#[tokio::test]
async fn a_process_rests_past_its_limit_and_closes() {
    let Some(fx) = Fixture::new() else { return };
    let (_input, rx) = unbounded_channel();
    let sink: Sink = Arc::new(|_| {});
    let run = run_launched_process(fx.config("one"), sink, rx, ProcessLaunch::Cold(Box::new(fx.command())), Vec::new(), None);
    parked::TEST_IDLE.scope(Duration::from_millis(600), run).await.unwrap();
    assert!(parked::has(&fx.session));
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(!parked::has(&fx.session), "the rest limit closed it");
    assert!(fx.gone().await);
    assert!(fx.next_turn(fx.resumed("two")).await.is_none());
}

#[tokio::test]
async fn parking_a_seventh_process_closes_the_oldest() {
    assert_eq!(parked::MAX_PARKED, 6);
    let _turn = RETIRE_ALL.lock().await;
    let scope = format!("cap-{}-", uuid::Uuid::new_v4());
    let mut fixtures = Vec::new();
    for index in 0..7 {
        let Some(mut fx) = Fixture::new() else { return };
        fx.session = format!("{scope}{index}");
        let (_input, rx) = unbounded_channel();
        let sink: Sink = Arc::new(|_| {});
        let run = run_launched_process(fx.config("one"), sink, rx, ProcessLaunch::Cold(Box::new(fx.command())), Vec::new(), None);
        parked::TEST_CAP.scope((parked::MAX_PARKED, scope.clone()), run).await.unwrap();
        fixtures.push(fx);
    }
    let parked_now = fixtures.iter().filter(|fx| parked::has(&fx.session)).count();
    assert_eq!(parked_now, 6, "the seventh parked process leaves six");
    assert!(!parked::has(&fixtures[0].session), "the oldest one is the one closed");
    assert!(fixtures[0].gone().await, "and its process died");
    assert!(fixtures[1..].iter().all(|fx| parked::has(&fx.session)), "the newer ones stay parked");
    assert!(fixtures[6].beating().await, "including the one just parked");
}

#[tokio::test]
async fn output_of_a_new_turn_while_parked_closes_the_process() {
    let Some(fx) = Fixture::new() else { return };
    fx.first_turn("burst").await.0.unwrap();
    assert!(parked::has(&fx.session));
    for _ in 0..40 {
        if !parked::has(&fx.session) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(!parked::has(&fx.session), "Claude woke up on its own");
    assert!(fx.gone().await);
}

#[tokio::test]
async fn stop_ends_the_process_instead_of_parking_it() {
    let Some(fx) = Fixture::new() else { return };
    fx.first_turn("one").await.0.unwrap();
    let config = fx.resumed("hang");
    let live = adopt_parked(&config, None).await.unwrap().expect("adopted");
    let (input, rx) = unbounded_channel();
    let sink: Sink = Arc::new(|_| {});
    let run = tokio::spawn(run_launched_process(config, sink, rx, ProcessLaunch::Live(Box::new(live)), Vec::new(), None));
    tokio::time::sleep(Duration::from_millis(600)).await;
    input.send(RunInput::Stop).unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(10), run).await.expect("the run settles").unwrap();
    assert!(!parked::has(&fx.session), "a stopped turn is not parked");
    assert!(fx.gone().await);
}

#[tokio::test]
async fn archiving_deleting_or_changing_the_task_closes_the_parked_process() {
    let _turn = RETIRE_ALL.lock().await;
    for how in ["discard", "end", "folder", "update"] {
        let Some(fx) = Fixture::new() else { return };
        fx.first_turn("one").await.0.unwrap();
        assert!(parked::has(&fx.session));
        match how {
            "discard" => warm::discard(&fx.session),
            "end" => end_lingering(&fx.session).await,
            "folder" => end_lingering_in(&fx.dir).await,
            _ => retire_parked_agents(),
        }
        assert!(!parked::has(&fx.session), "{how}");
        assert!(fx.gone().await, "{how}");
    }
}

#[tokio::test]
async fn a_parked_process_stays_in_the_registry_that_app_quit_kills() {
    let Some(fx) = Fixture::new() else { return };
    fx.first_turn("one").await.0.unwrap();
    let pid = fx.pid();
    assert!(process_registry().lock().unwrap().contains(&pid), "app quit kills it with the rest");
    parked::retire(&fx.session);
    assert!(fx.gone().await);
    assert!(!process_registry().lock().unwrap().contains(&pid), "nothing is left behind");
}

#[tokio::test]
async fn a_slash_command_is_never_parked_or_adopted() {
    let Some(fx) = Fixture::new() else { return };
    fx.first_turn("one").await.0.unwrap();
    assert!(parked::has(&fx.session));
    assert!(fx.next_turn(fx.resumed("/compact")).await.is_none());
    assert!(!parked::has(&fx.session), "a command that changes the session leaves no stale process");
    assert!(fx.gone().await);
}

#[tokio::test]
async fn a_worker_or_goal_run_is_not_eligible() {
    let Some(fx) = Fixture::new() else { return };
    let mut cloud = fx.config("one");
    cloud.provider = "codex".into();
    assert!(!parked::eligible(&cloud));
    let mut locked = fx.config("one");
    locked.skill = Some(("x".into(), PathBuf::from("x")));
    assert!(!parked::eligible(&locked));
}

/// The phase 1 experiment through the real code path: turn 1 hands a background agent's notice to
/// the model inside a Poll result, later turns need no tool. PARKED_LIVE=cold retires the parked
/// process between turns, which is what every turn did before.
/// PARKED_LIVE=park cargo test --lib live_cache_across_turns -- --ignored --nocapture
#[tokio::test]
#[ignore]
async fn live_cache_across_turns() {
    let mode = std::env::var("PARKED_LIVE").unwrap_or_else(|_| "park".into());
    std::env::set_var("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE", "1");
    let dir = PathBuf::from(std::env::var("PARKED_LIVE_DIR").expect("PARKED_LIVE_DIR names an empty folder"));
    std::fs::create_dir_all(&dir).unwrap();
    let session = format!("live-{}", uuid::Uuid::new_v4());
    let mut resume: Option<String> = None;
    for turn in 1..=4 {
        let mut config = tests::config("claude");
        config.session_id = session.clone();
        config.model = "sonnet".into();
        config.reasoning_effort = Some("medium".into());
        config.mode = "full".into();
        config.cwd = dir.clone();
        config.instructions = "Cache experiment.".into();
        config.resume_id = resume.clone();
        config.prompt = if turn == 1 {
            "Turn 1 of a cache experiment. Start ONE background subagent with the Agent tool (run_in_background: true, model: haiku) whose task is only to answer the word done, with no tools. Then call the Poll tool until you receive that subagent's completion notice, and then reply only: ok1".into()
        } else {
            format!("Turn {turn} of the experiment. Use no tools. Reply only: ok{turn}")
        };
        let (_input, rx) = unbounded_channel();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink: Sink = {
            let events = events.clone();
            Arc::new(move |event| events.lock().unwrap().push(event))
        };
        let started = std::time::Instant::now();
        let result = tokio::time::timeout(Duration::from_secs(420), run_inner(config, sink, rx, None, None)).await.expect("the turn hung");
        let events = events.lock().unwrap().clone();
        if let Some(id) = events.iter().rev().find(|event| event.kind == "session") {
            resume = Some(id.text.clone());
        }
        println!("LIVE {mode} turn {turn}: {result:?} in {:?}, session {:?}, said {:?}, parked {}", started.elapsed(), resume, said(&events), parked::has(&session));
        result.unwrap();
        if mode == "cold" {
            warm::discard(&session);
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }
    warm::discard(&session);
}
