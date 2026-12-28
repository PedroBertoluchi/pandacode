use super::*;
use rusqlite::params;

#[derive(Clone, Debug)]
pub(super) struct Attempt {
    model: String,
    mode: String,
    source_model: String,
    limit_at: i64,
    error_id: i64,
    message_id: i64,
}

pub(super) fn confirmed_limit(error: &str) -> bool {
    let first = error
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    [
        "you've hit your weekly limit",
        "you've hit your session limit",
        "you've hit your limit",
        "usage limit reached",
        "claude ai usage limit reached",
        "you have reached your usage limit",
        "rate limit reached",
        "rate limit exceeded",
        "api error: 429",
    ]
    .iter()
    .any(|prefix| first.starts_with(prefix))
}

pub(super) fn progress(e: &AgentEvent) -> bool {
    e.tool.is_some()
        || matches!(
            e.kind.as_str(),
            "tool"
                | "subagent"
                | "approval"
                | "approval_cancelled"
                | "input_request"
                | "input_cancelled"
                | "user"
                | "steer"
                | "turn_complete"
        )
}

fn safe_mode(mode: &str) -> bool {
    matches!(mode, "full" | "plan")
}

fn replayable(store: &Store, sid: &str, message_id: i64, error_id: i64) -> Result<bool> {
    let error: String = store
        .db
        .query_row(
            "SELECT content FROM messages WHERE session_id=?1 AND id=?2 AND role='error'",
            params![sid, error_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let detail = storage::error_text(&error);
    let banner = detail
        .lines()
        .next()
        .map(str::trim)
        .filter(|text| confirmed_limit(text));
    store
        .db
        .query_row(
            "SELECT stop_requested=0 AND EXISTS(
             SELECT 1 FROM messages WHERE session_id=?1 AND id=?2 AND role='user'
         ) AND EXISTS(
             SELECT 1 FROM messages WHERE session_id=?1 AND id=?3 AND role='error'
         ) AND NOT EXISTS(
             SELECT 1 FROM messages m WHERE m.session_id=?1 AND m.id>?2
             AND CASE m.role
               WHEN 'error' THEN m.id>?3
               WHEN 'assistant' THEN m.id>?3 OR COALESCE(trim(m.content,char(9)||char(10)||char(13)||' ')=?4,0)=0
               WHEN 'system' THEN m.id>?3 OR COALESCE(instr(m.content,'Account switched'||char(10)),0)<>1
               WHEN 'changes' THEN NOT EXISTS(
                 SELECT 1 FROM turn_changes c WHERE c.session_id=?1 AND c.message_id=m.id AND c.diff_bytes=0
                 AND CASE WHEN json_valid(c.summary,1) THEN
                   json_type(c.summary,'$.files')='array' AND json_array_length(c.summary,'$.files')=0
                   AND json_extract(c.summary,'$.attributed')=1 AND json_extract(c.summary,'$.truncated')=0
                   AND json_extract(c.summary,'$.additions')=0 AND json_extract(c.summary,'$.deletions')=0
                   AND json_type(c.summary,'$.error') IS NULL AND json_type(c.summary,'$.lastWriteAt') IS NULL
                 ELSE 0 END
               )
               ELSE 1
             END
         ) AND NOT EXISTS(
             SELECT 1 FROM message_attachments WHERE message_id=?2
         ) FROM sessions WHERE id=?1",
            params![sid, message_id, error_id, banner],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
}

fn stayed_on_claude(task: &Session, mode: &str) -> bool {
    task.provider == "claude"
        && task.mode == mode
        && task.status == "error"
        && !task.archived
        && task.remote_device.is_none()
        && task.cloud.is_none()
        && task.task_stage != "completed"
        && task.goal_state.is_none()
}

pub(super) fn after_limit(
    store: &Store,
    sid: &str,
    message_id: i64,
    source_model: &str,
    mode: &str,
    made_progress: bool,
) -> Option<RetryTurn> {
    let model = provider_settings::claude_reserve_model()?;
    let task = store.session(sid).ok()?;
    let failed = store.last_failed_turn(sid).ok()??;
    let limit_at = task.limited_at?;
    if !stayed_on_claude(&task, mode)
        || task.model != source_model
        || failed.message_id != message_id
    {
        return None;
    }
    let reason = if made_progress
        || !replayable(store, sid, message_id, failed.error_id).unwrap_or(false)
    {
        "Claude reached its limit after activity or with attachments. Review this turn before continuing with context."
    } else if !safe_mode(mode) {
        "Claude reached its limit. Choose a model and continue with context to review its approval settings first."
    } else if slash_commands::split_command(failed.text.trim()).is_some() {
        "Claude reached its limit on a harness command. Review the command before continuing."
    } else {
        return Some(RetryTurn {
            message_id,
            error_id: failed.error_id,
            expected_provider: "codex".into(),
            prompt: failed.text.clone(),
            text: failed.text,
            resume: false,
            recovery: None,
            reserve: Some(Attempt {
                model,
                mode: mode.into(),
                source_model: source_model.into(),
                limit_at,
                error_id: failed.error_id,
                message_id,
            }),
        });
    };
    let _ = store.message(sid, "system", reason);
    None
}

impl Attempt {
    pub(super) fn configure(
        &self,
        store: &Store,
        task: &Session,
        no_images: bool,
    ) -> Result<Session> {
        if !no_images
            || !stayed_on_claude(task, &self.mode)
            || !safe_mode(&self.mode)
            || task.model != self.source_model
            || task.limited_at != Some(self.limit_at)
            || !replayable(store, &task.id, self.message_id, self.error_id)?
            || provider_settings::claude_reserve_model().as_deref() != Some(&self.model)
            || bots::owner_of(store, &task.id)?.is_some()
        {
            return Err(
                "The task or reserve settings changed before the reserve could start.".into(),
            );
        }
        if providers::executable("codex").is_none()
            || !model_health::is_healthy("codex", &self.model)
        {
            return Err("The configured Codex reserve is unavailable. Check its installation and model, or continue with context.".into());
        }
        let task = store.configure(&task.id, "codex", &self.model, None)?;
        store.message(
            &task.id,
            "system",
            &format!(
                "Claude reached its usage limit. Starting {} (Codex) as the reserve.",
                self.model
            ),
        )?;
        Ok(task)
    }
}

pub(super) fn launch(
    app: tauri::AppHandle,
    sid: String,
    retry: RetryTurn,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        let state = app.state::<AppState>();
        let message_id = retry.message_id;
        let result = launch_operation_admitted(
            app.clone(),
            state.clone(),
            sid.clone(),
            None,
            None,
            OperationAdmission {
                expected_project: None,
                goal: None,
                team: None,
                cloud_attach: false,
                kind: None,
                command: None,
                retry: Some(retry),
                origin: Origin::Unattended,
            },
        )
        .await;
        if let Err(error) = result {
            if let Ok(store) = state.store.lock() {
                if store
                    .session(&sid)
                    .is_ok_and(|task| task.provider == "claude" && task.status == "error")
                    && store
                        .last_failed_turn(&sid)
                        .is_ok_and(|turn| turn.is_some_and(|turn| turn.message_id == message_id))
                {
                    let note = format!("Reserve did not start. {error}");
                    if store.message(&sid, "system", &note).is_ok() {
                        let _ = app.emit("sessions-changed", ());
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_confirmed_claude_limit_results() {
        for error in [
            "You've hit your weekly limit · resets Dec 24",
            "You've hit your limit",
            "API Error: 429 Too Many Requests",
            "Claude AI usage limit reached",
            "You have reached your usage limit",
        ] {
            assert!(confirmed_limit(error), "{error}");
        }
        for error in [
            "401 Unauthorized",
            "Approval denied",
            "Cancelled",
            "Network unavailable",
            "The usage dashboard returned 429",
            "503 Overloaded",
        ] {
            assert!(!confirmed_limit(error), "{error}");
        }
    }

    #[test]
    fn only_a_current_untouched_prompt_can_be_replayed() {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let project = store.add_project(&std::env::temp_dir()).unwrap();
        let task = store
            .create_session(&project.id, "claude", "sonnet", "full")
            .unwrap();
        let prompt = store
            .begin_task_turn(&task.id, "Continue the work")
            .unwrap();
        store
            .message(
                &task.id,
                "system",
                "Account switched\nUsing another account.",
            )
            .unwrap();
        store
            .message(&task.id, "assistant", "You've hit your limit")
            .unwrap();
        store
            .message(
                &task.id,
                "error",
                "You've hit your limit\nDetails:\nProvider note",
            )
            .unwrap();
        let error = store.last_failed_turn(&task.id).unwrap().unwrap().error_id;
        let marker: i64 = store.db.query_row(
            "INSERT INTO messages(session_id,role,content,created_at) VALUES(?1,'changes','',0) RETURNING id",
            [&task.id], |row| row.get(0),
        ).unwrap();
        store.db.execute(
            "INSERT INTO turn_changes(id,session_id,message_id,summary,created_at) VALUES('test',?1,?2,?3,0)",
            params![task.id,marker,r#"{"files":[],"additions":0,"deletions":0,"attributed":true,"truncated":false}"#],
        ).unwrap();
        assert!(replayable(&store, &task.id, prompt, error).unwrap());
        store.db.execute("UPDATE messages SET content='Partial answer' WHERE session_id=?1 AND role='assistant'", [&task.id]).unwrap();
        assert!(!replayable(&store, &task.id, prompt, error).unwrap());
        store
            .db
            .execute(
                "UPDATE messages SET content=?2 WHERE session_id=?1 AND role='assistant'",
                params![task.id, "You've hit your limit"],
            )
            .unwrap();
        store
            .db
            .execute(
                "UPDATE turn_changes SET summary=json_set(summary,'$.files',json('[{}]'))",
                [],
            )
            .unwrap();
        assert!(!replayable(&store, &task.id, prompt, error).unwrap());
        store
            .db
            .execute(
                "UPDATE turn_changes SET summary=json_set(summary,'$.files',json('[]'))",
                [],
            )
            .unwrap();
        store
            .db
            .execute("UPDATE turn_changes SET diff_bytes=12", [])
            .unwrap();
        assert!(!replayable(&store, &task.id, prompt, error).unwrap());
        store
            .db
            .execute("UPDATE turn_changes SET diff_bytes=0", [])
            .unwrap();
        store.request_stop(&task.id).unwrap();
        assert!(!replayable(&store, &task.id, prompt, error).unwrap());
        store.retry_task_turn(&task.id, prompt).unwrap_err();
        store.finish_task_turn(&task.id, false, false).unwrap();
        store.retry_task_turn(&task.id, prompt).unwrap();
        store.message(&task.id, "tool", "existing result").unwrap();
        assert!(!replayable(&store, &task.id, prompt, error).unwrap());
        assert!(safe_mode("plan") && safe_mode("full"));
        assert!(!safe_mode("ask") && !safe_mode("review") && !safe_mode("auto"));
    }
}
