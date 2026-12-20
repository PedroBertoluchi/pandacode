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
        || (e.kind == "text" && !e.text.trim().is_empty())
}

fn safe_mode(mode: &str) -> bool {
    matches!(mode, "full" | "plan")
}

fn replayable(store: &Store, sid: &str, message_id: i64, error_id: i64) -> Result<bool> {
    store
        .db
        .query_row(
            "SELECT stop_requested=0 AND EXISTS(
             SELECT 1 FROM messages WHERE session_id=?1 AND id=?2 AND role='user'
         ) AND EXISTS(
             SELECT 1 FROM messages WHERE session_id=?1 AND id=?3 AND role='error'
         ) AND NOT EXISTS(
             SELECT 1 FROM messages WHERE session_id=?1 AND id>?2
             AND (id>?3 OR role IS NULL OR (role<>'error' AND
                 NOT (role='system' AND COALESCE(instr(content,'Account switched'||char(10)),0)=1)))
         ) AND NOT EXISTS(
             SELECT 1 FROM message_attachments WHERE message_id=?2
         ) FROM sessions WHERE id=?1",
            params![sid, message_id, error_id],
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
            .message(&task.id, "error", "You've hit your limit")
            .unwrap();
        let error = store.last_failed_turn(&task.id).unwrap().unwrap().error_id;
        assert!(replayable(&store, &task.id, prompt, error).unwrap());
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
