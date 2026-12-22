# Task schedules

Agents and the user can schedule wake-ups and timed messages for any task (thread): "check the deploy in 20 minutes", "poll CI every hour", "every weekday at 09:00", or "when task B finishes, continue here". A schedule sends an ordinary message to its task when it fires, so it works with every harness.

## Module map

- Native: `src-tauri/src/schedules.rs` (types, validation, IPC commands), `src-tauri/src/schedules/firing.rs` (the clock loop, delivery, `run_finished`), `src-tauri/src/schedules/tools.rs` (agent tools), `src-tauri/src/schedules/tests.rs`. Clock arithmetic is shared with bots: `next_run_on`/`next_run_zoned` in `src-tauri/src/bots/schedule.rs`.
- Window: the Schedules panel is `src/schedules-panel.ts` (see Schedules panel below); the IPC contract is `src/schedules-api.ts` (keep it in step with `schedules.rs`); the thread panel is `src/schedules-thread.ts`, Settings → Schedules is `src/schedules-settings.ts`, and preview mocks are in `src/preview-schedules.ts`.

## Tables (schema 35)

- `task_schedules`: one row per schedule. `session_id` is the receiving task and `watch_session_id` the watched task for `after`; both cascade on task deletion. `created_by` is `user` or `agent`, and `created_by_session` (set to null when that task is deleted) is the agent's thread. Also `kind`, `interval_minutes`, `time_of_day` (HH:MM local), `days` (JSON, 0 = Sunday), `only_on_success`, `next_run_at`, `last_run_at`, `enabled`, `run_count`, `max_runs`, `consecutive_failures`, `trigger_ok` (the pending `after` trigger's result), `workflow_id` (indexed; groups a workflow's steps), `chain_from_id` (a workflow step's predecessor), `new_task` (added at every open when missing, default 0) `last_task_id` (added at every open when missing; the task the latest new-task run started, set to null when that task is deleted), `agent_provider`, `agent_model` and `agent_effort` (optional schedule leader), and `agent_fallbacks` (JSON list of `{provider, model, effort?}`; NULL uses the project default, `[]` turns fallback off).
- `task_schedule_runs`: the run history. `schedule_id` has no foreign key, so history outlives a deleted schedule. Each run records an outcome (`started`, `queued`, `skipped` or `failed`), a detail, its sequence number and whether it was `manual` (Run now), plus the `provider`, `model` and `effort` that ran and, on a fallback, the agent it replaced (`fallback_from`). A new-task run is recorded against the task it started, so deleting that task deletes the run. Only the newest 200 runs per task are kept.
- `scheduler_settings`: one JSON row (`SchedulerSettings`).

## Commands

`schedules_list {sessionId?}`, `schedule_create {input}`, `schedule_update {scheduleId, input}`, `schedule_set_enabled {scheduleId, enabled}`, `schedule_delete {scheduleId}`, `schedule_run_now {scheduleId}` (returns a `ScheduleRun`), `schedule_snooze {scheduleId, minutes}`, `schedule_runs {sessionId?, scheduleId?, limit}`, `scheduler_settings`, `scheduler_set_settings {settings}`, `schedules_windows` (read only, see Schedules panel). Every mutation emits `schedules-changed {sessionId | null}`.

Validation rules:
- Title: at most 120 characters. When it is empty, it defaults from the prompt.
- Prompt: 1 to 8000 characters.
- Interval: 5 to 10080 minutes.
- Times: HH:MM.
- Weekly days: a non-empty set from 0 to 6.
- Once: within 366 days and not more than 1 minute in the past.
- Max runs: 1 to 1000, or none. An edit cannot set Max runs at or below the runs already made.
- The target task must exist and must not be a draft.
- `newTask` is refused with `after`: "A new-task schedule needs a clock: once, interval, daily, weekdays or weekly."
- The watched task must be in the same project and must not be the target.
- An `after` schedule is refused, with "This would loop: …", when enabled `after` schedules lead from its target back to its watched task. The check runs on create, update and re-enable.
- An agent pin is a known harness id (the list `configure` accepts) with a model; one without the other is refused with "Pick both an agent and its model, or neither."

## Firing

- The clock loop ticks once at startup and then every 15 s. Overdue runs after a restart fire once; there is no backlog. Before a run fires, the loop advances `next_run_at` and `run_count` under the store lock. A one-off schedule, or one that reaches `max_runs`, turns off after the run.
- **Paused** holds everything: due runs stay due, and resuming triggers a tick right away.
- `after` schedules: `schedules::run_finished` (called from `lib.rs` beside `bots::run_finished`, and from `remote/mirror.rs` when a mirror's turn ends unstopped) does not fire anything itself. It marks the watching schedules due (`next_run_at = now`, respecting enabled, onlyOnSuccess and maxRuns), and the loop fires them. So a pause holds triggers, and several quick finishes coalesce into one pending run. An `after` schedule runs at most once per 30 s.
- Delivery uses `send_prompt` in `lib.rs`, the same routing as the composer: team tasks start their architect, mirrors go to their host, and anything else starts a turn here. When the thread's agent is running, or its team is active (architect `running`/`waiting` or any worker running), the message is queued instead (`message_queue::add` + `queue-changed`).
- A schedule that names an agent switches the thread to it before its message starts: `Store::configure` (the same call the model picker makes, so it nulls the saved harness session, the goal and Codex settings, and queues a context handoff), then the thread's usage-limit state is cleared, because the old harness's limit says nothing about the new one and a set limit keeps the queue from draining. The run's detail names the switch (`Started a turn on codex · gpt-5.2-codex`).
- That switch is refused where the thread's turns are not this computer's: a team (its architect leads), a mirror (its host owns the harness) and a cloud machine are recorded as `skipped` with the reason. A busy thread keeps its current harness for the queued message, and the run detail says so; the pin applies from the next run.
- An open harness console with no agent run cannot take a message (the window's queue cannot send to it either), so that thread's due schedules are left due: not advanced, not counted as failures, no run recorded. They fire on the first tick after the console closes. Run now refuses with a message instead.
- The loop reads due threads, checks consoles without holding the store lock, then advances; `advance` only succeeds if `run_count` is unchanged, so overlapping ticks never run a schedule twice.
- Archived threads are recorded as `skipped` ("Thread is archived"). A delivery error is recorded as `failed`; after 3 failures in a row the schedule turns off, and the run detail says so.

## Fallback agents

A schedule can list up to 8 fallback agents, each with a model and an effort. A schedule without its own list uses the project's default list (`projectFallbackChains` in the settings), and an empty list turns fallback off. `src-tauri/src/schedules/fallback.rs` holds the chain.

- The next agent is tried only when the current one cannot serve the run: a usage limit, a login that ran out, a provider outage or a harness that is not installed. A failure of the work itself, or a run the user stopped, never switches.
- Before a run, an agent that cannot start is passed over. During a run, the turn that ended is matched by its message id, so a later message in the same thread never triggers the chain.
- The switch happens in the same task, with the usual context handoff. The message opens with a note that names both agents, says why, and tells the next agent to check what is already done and never repeat a message, payment, publication or other external action.
- Every attempt is a row in the run history. An `after` schedule waits for the last agent, not for the one that failed.
- When the list runs out, the task ends with the last error.
- `claude_reserve` (one Codex model for any chat) stays separate and is not used for a run that still has a fallback agent.
- A thread that belongs to a team, to another computer or to the cloud never uses the chain: a lost link there does not prove that the message was not taken.
- A run queued behind other work, or held back because its thread got busy, showed a console or PandaCode was closing, goes through the message queue and has no fallback.
- Deleting or pausing the schedule stops the chain before the next agent.
- A schedule that does not name its own agent stays on the agent that took over; one that names it goes back to that agent on the next run.

## New task each time

A schedule with `new_task` (`newTask` in the IPC types) does not message its thread. That thread (`session_id`) is the template: each run creates a task in its project with `create_board_task`, copying the template's harness, model and mode (as `pandacode_create_task` copies the current task's). The title is `<schedule title> · YYYY-MM-DD HH:MM` (local time, cut to fit 200 bytes), the description is the prompt, and `send_prompt` starts it with the usual message and trace block. The run is recorded as `started` ("Started a new task") against the new task, and `last_task_id` is set. If creating or starting fails, a `failed` run is recorded on the template, with the usual 3-failure rule.

The template being archived, busy, leading a busy team or showing an open console does not hold the run, and Run now works while its console is open. The remote team gate is still checked on the template. A phone cannot set `newTask` (it is always off for a new remote schedule) and keeps it when editing.

## Workflows

A workflow is a chain of `after` steps sharing a `workflowId` (at most 64 characters). A step's `chainFromId` names the step before it. The predecessor must be in the same project, and its target thread must be the thread this step watches; only `after` schedules can be chained. A chained step arms only when its predecessor's `last_run_at` is newer than its own. So it runs once per pass, after the previous step has woken its thread, and never on an unrelated turn end of that thread. Steps without `chainFromId` keep plain `after` behaviour. The loop check still applies: a pass that returns to an earlier thread must start from a clock or one-off step, not from a plain `after` step.

User-facing errors say "thread", not "task".

## Trace format

The UI parses this text; keep it exact.

```
{prompt}

Scheduled wake-up (PandaCode scheduler): {title}
Schedule ID: {id} · {cadence} · run {n}[ of {max}] · set by {the user|this thread's agent|an agent in “{task title}” ({task id})}[ · started with Run now]
Trigger: {clock time reached|Run now|“{title}” ({id}) finished successfully|“{title}” ({id}) finished with an error} · local time {YYYY-MM-DD HH:MM}
From: “{title}” ({id}). Reply there with pandacode_schedule_message if useful.
You set this earlier in this thread. Pick up where you left off; cancel it with pandacode_cancel_schedule if it is no longer needed.
```

- The `From:` line appears only when an agent in another thread created the schedule.
- The last line appears only for an agent's self wake-up.
- The cadence wording is lower case: `every 30 min`, `weekdays at 09:00`, `Mon, Fri at 18:30`, `once`, `after “X” finishes`.
- A Run now always reports `Run now` as its trigger.
- `TRACE_HEADER` is exported from both `schedules.rs` and `schedules-api.ts`.

## Agent tools

`with_schedules` in `schedules/tools.rs` joins the host chain in `lib.rs` beside `bots::tools::with_bot`. It is added only while `agentsMaySchedule` is on, and never in bot conversations, which use `bot_schedule`.

- `pandacode_schedule_wakeup {note, title?, kind?, inMinutes | at, intervalMinutes, timeOfDay, days, afterTaskId, onlyOnSuccess, maxRuns}`: wakes this thread later.
  - When `kind` is left out it is inferred: `afterTaskId` → `after`, `days` → `weekly`, `intervalMinutes` → `interval`, `timeOfDay` → `daily`, else `once`. Missing fields are named in the error ("kind interval needs intervalMinutes (5 to 10080).").
  - `afterTaskId` fires when that thread's run ends; a run in progress counts. A wake-up cannot watch its own thread ("…would wake on its own turn end").
  - `at` takes RFC 3339, a local `YYYY-MM-DDTHH:MM`, or a local `HH:MM` (its next occurrence).
- `pandacode_schedule_message {taskId, text, …timing}`: messages another task in the same project.
- `pandacode_schedule_task {title, prompt, …timing}`: starts a NEW task in this project later, instead of waking this thread. This thread is the template. The timing arguments are those of `pandacode_schedule_wakeup`, except that `afterTaskId` and `kind` `after` are refused ("A new-task schedule needs a clock: …"). The schedule counts toward `agentLimitPerTask` and gets the same default of 20 runs.
- `pandacode_list_schedules {taskId?, project?}`: lists schedules (each carries `newTask` and `lastTaskId`) with their last 5 runs. The result also has `thisTaskId` and the project's open `tasks` (id, title, running; at most 50), so agents can find IDs.
- `pandacode_cancel_schedule {scheduleId}`: allowed only for agent-created schedules in this project that target this thread or that this thread created. A user-created schedule is refused with "Ask the user to remove it in Settings → Schedules."

Every result carries `nowLocal`; created schedules also carry their `id`, `cadence` and `nextRunLocal`. Agents cannot edit or pause schedules: they cancel and recreate them.

Limits and approvals:
- Each creating thread may have up to `agentLimitPerTask` active agent schedules (default 10).
- Agent schedules without `maxRuns`: `after` runs once, other recurring kinds stop after 20 runs. Create results include `stopsAfter` ("runs once; pass maxRuns for repeats", "stops after 20 runs; pass maxRuns up to 1000 to keep going").
- Wake-up, list and cancel need no approval. They are `schedules::tools::self_scoped`, which the Claude allow-list in `providers.rs` checks.
- `pandacode_schedule_task` is an approval tool while `askBeforeMessagingOtherTasks` is on too, since it starts turns outside the calling thread. It is not `self_scoped` and, like `pandacode_schedule_message`, is in `ALWAYS_ASK`.
- `pandacode_schedule_message` is an approval tool while `askBeforeMessagingOtherTasks` is on. It is in `cloud::deploy::ALWAYS_ASK`, so it asks even in Full mode, but only while the setting makes it an approval tool.
- `TURN_ENDS` in `lib.rs` tells agents that `pandacode_schedule_wakeup`, when listed, survives the turn.

## Settings

`agentsMaySchedule` (default on), `askBeforeMessagingOtherTasks` (on), `paused` (off), `agentLimitPerTask` (10, 0 to 100), `projectFallbackChains` (empty; the default fallback agents per project id), `windowsSchedulesPath` (empty; an absolute path to a `.json` file, edited in Settings → Schedules).

## Schedules panel

The sidebar's Schedules entry opens a dialog (`src/schedules-panel.ts`, ordering and tones in `src/schedules-panel-model.ts`) and, on hover or focus, a popover with the next 10 enabled schedules of every project: title, project, cadence, next run in local time and the last run's result (OK, Error, Skipped or Not run yet). The dialog has a PandaCode tab (every schedule, switched on first, a switch and Open last task, which opens `lastTaskId`, or the receiving thread when there is none) and a Windows tab. Both use the commands above; the dialog's Settings button opens Settings → Schedules.

The Windows tab is read only. `schedules_windows` reads the one file saved in `windowsSchedulesPath` (`src-tauri/src/schedules/windows_tasks.rs`; the webview never passes a path; at most 4 MB, UTF-8 with or without a byte-order mark) and returns `{configured, generated, tasks, warning}`. An empty path means `configured` is false and the tab is hidden. A missing, oversized or malformed file returns a `warning` and no tasks, never an error. The file is `{"gerado": "YYYY-MM-DDTHH:MM:SS", "tarefas": [{"nome", "faz", "ia", "marca", "quando", "proxima", "ultima", "resultado", "comando"}]}` with every field a string: `ia` is `script`, `abre IA` or `IA só com novidade`; `marca` is empty, `apagar`, `quebrado` or `desligada`; `resultado` is `ok` or `erro N`. A `quebrado` mark or an `erro` result is red, `desligada` is grey, and the command shows when hovering the name. The browser preview serves `window.__windowsSchedules` for the tab.
