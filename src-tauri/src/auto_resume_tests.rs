use super::*;

const OOM: &str = "Agent exited before completing its response\nmemory allocation of 4030 bytes failed";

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
    db.message(&sid,"error",OOM).unwrap();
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
    db.message(&sid,"error",OOM).unwrap();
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

fn fails(store: &Store, sid: &str) {
    store.message(sid,"error",OOM).unwrap();
    store.finish_task_turn(sid,false,false).unwrap();
}

fn never_repeats(store: &Store, sid: &str, case: &str) {
    assert!(pending(store,sid).unwrap().is_none(),"{case}");
    assert_eq!(next(store,sid).unwrap(),Next::Manual,"{case}");
    assert!(interrupted(store,now()-RECENT_MS,&[]).unwrap().is_empty(),"{case}");
}

#[test]
fn a_turn_with_any_action_is_never_repeated_by_itself() {
    for case in ["tool","subagent","approval","approval_cancelled","input_request","input_cancelled","user","steer","turn_complete","limited","tool_on_text"] {
        let path = file();
        let (store,sid,turn) = active(&path);
        let db = Mutex::new(store);
        let effects = Activity::new(turn);
        let mut event = crate::event(&sid,case,"");
        if case=="tool_on_text" {
            event.kind = "text".into();
            event.tool = Some(crate::providers::ToolActivity { id:"t".into(), name:"Bash".into(), status:"running".into(), input:String::new(), output:String::new(), write_paths:None });
        }
        effects.observe(&db,&event);
        let store = db.into_inner().unwrap();
        fails(&store,&sid);
        assert!(recover(&store,&sid,&effects,"memory").unwrap().is_none(),"{case}");
        never_repeats(&store,&sid,case);
        drop(store);
        never_repeats(&Store::open(&path).unwrap(),&sid,case);
        std::fs::remove_file(path).unwrap();
    }
}

#[test]
fn an_action_during_a_resumed_run_stops_the_next_attempt() {
    for case in ["tool","subagent","approval"] {
        let (db,sid,ticket) = failure();
        claim(&db,&sid,&ticket).unwrap();
        db.retry_task_turn(&sid,ticket.turn).unwrap();
        let db = Mutex::new(db);
        let effects = Activity::new(ticket.turn);
        effects.observe(&db,&crate::event(&sid,"text","partial"));
        effects.observe(&db,&crate::event(&sid,case,""));
        let db = db.into_inner().unwrap();
        fails(&db,&sid);
        assert!(recover(&db,&sid,&effects,"memory").unwrap().is_none(),"{case}");
        never_repeats(&db,&sid,case);
    }
}

#[test]
fn an_action_blocks_the_resume_even_when_the_database_refuses_to_forget_it() {
    let (store,sid,turn) = active(Path::new(":memory:"));
    store.db.execute_batch("CREATE TRIGGER keep_recovery BEFORE DELETE ON turn_recovery BEGIN SELECT RAISE(ABORT,'disk I/O error'); END").unwrap();
    let db = Mutex::new(store);
    let effects = Activity::new(turn);
    effects.observe(&db,&crate::event(&sid,"subagent",""));
    let store = db.into_inner().unwrap();
    fails(&store,&sid);
    assert!(recover(&store,&sid,&effects,"memory").unwrap().is_none());
    never_repeats(&store,&sid,"refused delete");
}

#[test]
fn the_restart_continuation_never_resends_the_request_and_forbids_repeating_actions() {
    assert!(!PROMPT.contains("Investigate"));
    assert!(PROMPT.contains("Never repeat external actions"));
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
        db.message(&sid,"error",OOM).unwrap();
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
    let exit = diagnostics::EXIT;
    let closed = format!("{exit}\nDetails:\nstream closed");
    let denied = format!("{exit}\nError: permission denied\nAborted");
    let hook = format!("{exit}\ncommand blocked by hook\nmemory allocation of 12 bytes failed");
    for (error,category) in [(OOM,"memory"),(exit,"exit"),(closed.as_str(),"exit"),
        (denied.as_str(),"other"),(hook.as_str(),"other"),
        ("connection reset by peer\nDetails:\nError: 403 Forbidden\nstream closed","other"),
        ("connection reset by peer","disconnect"),("connection reset by peer: usage limit","limit"),
        ("stream disconnected before completion","disconnect"), ("connection reset by peer: permission denied","other"),
        ("stream was interrupted: requires authentication","auth"),("cancelled","other"),("blocked","other")] {
        assert_eq!(reason("codex",error),category,"{error}");
    }
}

#[test]
fn recovery_only_resumes_on_the_account_that_ran_the_turn() {
    let (db,sid,ticket) = failure();
    db.db.execute_batch("UPDATE turn_recovery SET account='other'").unwrap();
    assert!(claim(&db,&sid,&ticket).is_err());
    assert!(pending(&db,&sid).unwrap().is_none());
}

#[test]
fn a_recovery_run_is_never_moved_to_another_account() {
    crate::account_pool::keep_account("recovering",true);
    assert!(crate::account_pool::kept("recovering"));
    crate::account_pool::keep_account("recovering",false);
    assert!(!crate::account_pool::kept("recovering"));
}

#[test]
fn the_conversation_says_it_will_resume_and_stop_cancels_the_wait() {
    let (db,sid,ticket) = failure();
    let notice: String = db.db.query_row("SELECT content FROM messages WHERE role='system' ORDER BY id DESC LIMIT 1", [], |r|r.get(0)).unwrap_or_default();
    assert!(notice.contains("Resuming the saved conversation in 5 seconds"));
    db.request_stop(&sid).unwrap();
    assert!(claim(&db,&sid,&ticket).is_err());
}

#[test]
fn the_log_keeps_the_error_and_an_unreadable_task_is_tried_again() {
    assert!(failure_line(7,"exit",false,"config\nbad key").contains("bad key"));
    let (line,settled) = unresolved("task-1",&Err("disk I/O error".into())).unwrap();
    assert!(line.contains("task-1") && line.contains("disk I/O error") && !settled);
    assert!(unresolved("task-1",&Ok(Next::Manual)).unwrap().1);
}

#[test]
fn a_newer_database_without_the_recovery_table_still_continues_after_a_restart() {
    let (db,sid,_) = active(Path::new(":memory:"));
    db.db.execute_batch("DROP TABLE turn_recovery; UPDATE sessions SET status='interrupted',restart_interrupted=1").unwrap();
    assert_eq!(interrupted(&db,now()-RECENT_MS,&[]).unwrap(),vec![sid.clone()]);
    assert_eq!(next(&db,&sid).unwrap(),Next::Continue);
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

const LOST: &str = "API Error: Can't reach the API server \u{2014} check your internet or DNS (ENOTFOUND)";

fn offline_after(kinds: &[&str]) -> (Store,String,i64) {
    let (mut db,sid,turn) = active(Path::new(":memory:"));
    for kind in kinds { db = observe(db,&sid,turn,kind); }
    fails(&db,&sid);
    (db,sid,turn)
}

#[test]
fn a_lost_connection_is_recognized_from_the_literal_message() {
    let details = format!("{LOST}\nDetails:\nWarning: claude.ai MCP servers blocked by enterprise policy: claude.ai Claude Docs, claude.ai Canva");
    for error in [LOST,details.as_str()] { assert_eq!(reason("claude",error),"network","{error}"); }
    for (error,cause) in [("Invalid API key \u{b7} Please run /login","auth"),("You've hit your usage limit","limit"),("The build failed","other")] {
        assert_eq!(reason("claude",error),cause);
    }
}

#[test]
fn a_lost_connection_resumes_the_saved_conversation_even_after_tools_queue_or_schedule() {
    let (db,sid,turn) = offline_after(&["tool","subagent","steer"]);
    crate::message_queue::add(&db,&sid,"later",&serde_json::json!([])).unwrap();
    db.db.execute("INSERT INTO task_schedule_runs(id,schedule_id,session_id,title,at,outcome,sequence) VALUES('r','s',?1,'wake',?2,'started',1)",params![sid,now()]).unwrap();
    let ticket = stage_network(&db,&sid,turn).unwrap().unwrap();
    assert!(ticket.network());
    assert_eq!(ticket.cancellable_for(),RECENT_MS);
    assert_eq!(interrupted(&db,now()-RECENT_MS,&[]).unwrap(),vec![sid.clone()],"kept across a restart");
    assert_eq!(next(&db,&sid).unwrap(),Next::Recover(ticket.clone()));
    db.message(&sid,"system","a note while it waits").unwrap();
    let requests = |db: &Store| db.db.query_row("SELECT count(*) FROM messages WHERE role='user'",[],|r|r.get::<_,i64>(0)).unwrap();
    let before = requests(&db);
    claim(&db,&sid,&ticket).unwrap();
    db.retry_task_turn(&sid,turn).unwrap();
    assert_eq!(requests(&db),before,"the request is not sent again");
    assert!(claim(&db,&sid,&ticket).is_err(),"one resume per failure");
}

#[test]
fn a_lost_connection_never_resumes_what_was_stopped_archived_completed_or_limited() {
    for (case,change) in [
        ("archived","UPDATE sessions SET archived=1"),("completed","UPDATE sessions SET task_stage='completed'"),
        ("limited","UPDATE sessions SET limited_at=1"),("stopped","UPDATE sessions SET stop_requested=1"),
        ("no session","UPDATE sessions SET resume_id=NULL"),("goal",r#"UPDATE sessions SET goal_state='{"threadId":"t","objective":"o","status":"paused","tokenBudget":null,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":1,"updatedAt":1}'"#),
        ("session","UPDATE sessions SET resume_id='changed'"),("moved on","UPDATE sessions SET status='running'"),
    ] {
        let (db,sid,turn) = offline_after(&["tool"]);
        if !matches!(case,"session" | "moved on") {
            db.db.execute_batch(change).unwrap();
            assert!(stage_network(&db,&sid,turn).unwrap().is_none(),"{case} before");
            continue;
        }
        let ticket = stage_network(&db,&sid,turn).unwrap().unwrap();
        db.db.execute_batch(change).unwrap();
        assert!(claim(&db,&sid,&ticket).is_err(),"{case} while waiting");
    }
    for change in ["UPDATE sessions SET archived=1","UPDATE sessions SET task_stage='completed'","UPDATE sessions SET limited_at=1"] {
        let (db,sid,turn) = offline_after(&["tool"]);
        let ticket = stage_network(&db,&sid,turn).unwrap().unwrap();
        db.db.execute_batch(change).unwrap();
        assert!(claim(&db,&sid,&ticket).is_err(),"{change}");
        assert_eq!(next(&db,&sid).unwrap(),Next::Manual,"{change}");
    }
    let (db,sid,turn) = offline_after(&["tool"]);
    let ticket = stage_network(&db,&sid,turn).unwrap().unwrap();
    db.request_stop(&sid).unwrap();
    assert!(claim(&db,&sid,&ticket).is_err());
    let (db,sid,turn) = offline_after(&["tool"]);
    let ticket = stage_network(&db,&sid,turn).unwrap().unwrap();
    db.message(&sid,"user","new").unwrap();
    db.db.execute("UPDATE messages SET created_at=?1 WHERE content='new'",[now()+1]).unwrap();
    assert!(claim(&db,&sid,&ticket).is_err());
    assert!(pending(&db,&sid).unwrap().is_none());
}

#[test]
fn a_cancelled_wait_is_forgotten_even_if_the_task_is_reopened() {
    let (db,sid,turn) = offline_after(&["tool"]);
    let ticket = stage_network(&db,&sid,turn).unwrap().unwrap();
    db.db.execute_batch("UPDATE sessions SET task_stage='completed'").unwrap();
    assert!(pending(&db,&sid).unwrap().is_none());
    abandon(&db,&sid,&ticket).unwrap();
    db.db.execute_batch("UPDATE sessions SET task_stage='review'").unwrap();
    assert!(pending(&db,&sid).unwrap().is_none());
    assert!(interrupted(&db,now()-RECENT_MS,&[]).unwrap().is_empty());
    let newer = stage_network(&db,&sid,turn).unwrap().unwrap();
    abandon(&db,&sid,&Ticket { stamp: newer.stamp-1, ..newer.clone() }).unwrap();
    assert_eq!(pending(&db,&sid).unwrap(),Some(newer));
}

#[test]
fn lost_connections_without_progress_are_bounded_and_progress_starts_the_count_again() {
    let (mut db,sid,turn) = offline_after(&[]);
    for attempt in 0..NETWORK_ATTEMPTS {
        let ticket = stage_network(&db,&sid,turn).unwrap().unwrap();
        assert_eq!(ticket.attempts,attempt);
        claim(&db,&sid,&ticket).unwrap();
        db.retry_task_turn(&sid,turn).unwrap();
        fails(&db,&sid);
    }
    assert!(stage_network(&db,&sid,turn).unwrap().is_none());
    db = observe(db,&sid,turn,"tool");
    assert_eq!(stage_network(&db,&sid,turn).unwrap().unwrap().attempts,0);
}

#[test]
fn a_provider_that_keeps_dropping_after_progress_stops_resuming_until_a_new_request() {
    let (mut db,sid,turn) = offline_after(&["tool"]);
    for _ in 0..NETWORK_TOTAL {
        let ticket = stage_network(&db,&sid,turn).unwrap().unwrap();
        claim(&db,&sid,&ticket).unwrap();
        db.retry_task_turn(&sid,turn).unwrap();
        db = observe(db,&sid,turn,"tool");
        fails(&db,&sid);
    }
    assert!(stage_network(&db,&sid,turn).unwrap().is_none());
    let next = db.begin_task_turn(&sid,"Again").unwrap();
    fails(&db,&sid);
    assert!(stage_network(&db,&sid,next).unwrap().is_some());
}

#[tokio::test(start_paused = true)]
async fn thirty_waiting_conversations_resume_one_at_a_time_once_the_connection_is_back() {
    use std::sync::Arc;
    let gate = Arc::new(network::Gate::new());
    let begun = tokio::time::Instant::now();
    let back = begun + Duration::from_secs(600);
    let started = Arc::new(Mutex::new(Vec::new()));
    let runs: Vec<_> = (0..30).map(|id| {
        let (gate,started) = (gate.clone(),started.clone());
        tokio::spawn(async move {
            let stopped = move || id==7 && begun.elapsed() > Duration::from_secs(60);
            network::resume(&gate,|| !stopped(),|| async { tokio::time::Instant::now() >= back },|| async {
                started.lock().unwrap().push((id,tokio::time::Instant::now()));
                true
            }).await
        })
    }).collect();
    for (id,run) in runs.into_iter().enumerate() {
        assert_eq!(run.await.unwrap(),if id==7 { network::Step::Gone } else { network::Step::Started });
    }
    let started = started.lock().unwrap();
    assert_eq!(started.len(),29);
    assert_eq!(started.iter().map(|(id,_)|id).collect::<HashSet<_>>().len(),29);
    assert!(started[0].1 >= back);
    assert!(started.windows(2).all(|pair| pair[1].1-pair[0].1 >= Duration::from_secs(15)));
}

#[tokio::test(start_paused = true)]
async fn a_refused_start_is_tried_again_and_does_not_hold_the_line() {
    let gate = network::Gate::new();
    let tries = std::cell::Cell::new(0);
    let step = network::resume(&gate,|| true,|| async { true },|| async { tries.set(tries.get()+1); tries.get()==3 }).await;
    assert_eq!((step,tries.get()),(network::Step::Started,3));
}

#[test]
fn a_queue_that_waited_for_the_person_stays_held_after_the_connection_returns() {
    use crate::message_queue::{clear_recovered_hold, is_queue_held, set_queue_hold_state};
    for (reason, end) in [("stopped", "failed"), ("restart", "failed"), ("stopped", "limited"), ("restart", "reset")] {
        let sid = uuid::Uuid::new_v4().to_string();
        set_queue_hold_state(&sid, true, Some(reason));
        set_queue_hold_state(&sid, true, Some(end));
        set_queue_hold_state(&sid, true, Some(end));
        assert!(clear_recovered_hold(&sid, &["limited", "reset", "failed"]).is_none(), "{reason} then {end}");
        assert!(is_queue_held(&sid), "{reason}");
        set_queue_hold_state(&sid, false, None);
        set_queue_hold_state(&sid, true, Some("failed"));
        assert!(clear_recovered_hold(&sid, &["failed"]).is_some(), "{reason}: the person freed it before this failure");
        assert!(!is_queue_held(&sid), "{reason}");
    }
}

#[test]
fn a_refused_wait_leaves_nothing_to_resume_when_the_task_is_reopened() {
    let (db,sid,turn) = offline_after(&["tool"]);
    db.db.execute_batch("UPDATE sessions SET archived=1").unwrap();
    assert!(stage_network(&db,&sid,turn).unwrap().is_none());
    db.db.execute_batch("UPDATE sessions SET archived=0").unwrap();
    assert!(pending(&db,&sid).unwrap().is_none());
}
