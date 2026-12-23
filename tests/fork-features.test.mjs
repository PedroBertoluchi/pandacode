import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const FORK_MARKERS = {
  'src/main.ts': ['data-action="central"', 'else if (ending && !retrying) setQueueHold(sessionId, ending);', 'data-action="schedules-panel"', 'renderCentral();\n  if (state.sessions.length) void loadLeadChildren();', "if (event.kind === 'text' || event.kind === 'usage' || event.kind === 'tool' || (event.kind as string) === 'thinking') contextControl.activity(event.sessionId);", 'startIpcHeartbeat();', 'startLoopAnimations();', 'windowCalm() ? CALM_NAVIGATION_MS : STREAM_NAVIGATION_MS'],
  'src/stream-priority.ts': ['windowCalm() ? calmStreamWait(now) : 0'],
  'src/turn-card.ts': ['document.hidden || windowCalm()'],
  'src/trace-motion.ts': ['windowCalm() || rushed()', 'rushed() ? 0 : Math.max(0, (unfolded'],
  'src/motion.ts': ["animation.playState === 'paused') continue;"],
  'src/startup-coordination.ts': ['projects.length !== state.projects.length'],
  'src/context-status.ts': ['CACHE_TTL_MS = 60 * 60_000', 'COLD_HANDOFF_TOKENS = 100_000'],
  'src/context-control.ts': ['data-alert="${expired ? \'expired\' : \'none\'}"'],
  'src/settings-sections.ts': ['suggest right project open there'],
  'src-tauri/src/lib.rs': ['PandaCode may keep the process open for your next message', 'lock_watchdog::watch(app.handle().clone());', 'auto_resume::start(app.handle().clone());', 'central::with_central(host,', 'feature_requests::with_feature_requests(host,', 'schedules::fallback::bind_turn(&session_id, turn_message_id, &attachment_text);', 'schedules::fallback::launch(app, session_id, retry).await;'],
  'src-tauri/src/schedules/firing.rs': ['if !new_task && console_held(&session_id)', '!schedule.new_task && console_only(&state, &schedule.session_id)'],
  'src-tauri/src/schedules/wording.rs': ['let own = !schedule.new_task && creator'],
  'src/app-updates.ts': ["let mode: UpdateMode = 'automatic';"],
  'src-tauri/src/providers.rs': ['bound.push_str(CLAUDE_WORKER_NO_SUBAGENTS);', 'parked::park(&session_id, &protocol.config.cwd, live);', 'if let Some(live) = adopt_parked(&config, host.as_ref()).await? {', 'parked::end_in(&folder).await;', 'self.claude_cache_ttl_ms = Some(3_600_000);'],
  'src-tauri/src/providers/parked.rs': ['pub(super) const MAX_IDLE: Duration = Duration::from_secs(55 * 60);'],
  'src-tauri/src/providers/warm.rs': ['parked::keeps_or_retire(&config.session_id, &key, config.resume_id.as_deref())', 'parked::retire(session_id);\n    discard_for_session(session_id);'],
  'src-tauri/src/local_models/runner/context.rs': ['prompt.starts_with(crate::architect::RULES_HEAD)'],
  'src-tauri/src/web_server.rs': ['["schedules_windows", "prepare_update_restart"', '"central_ensure"', '"project_hint_folders"', '"feature_requests_list"', '"architect_lead_teams"', '"handoff_to_new_chat"'],
};

test('fork features survive an upstream merge', () => {
  for (const [path, markers] of Object.entries(FORK_MARKERS)) {
    const source = read(path);
    for (const marker of markers) assert.ok(source.includes(marker), `${path} lost the fork marker ${marker}`);
  }
});

test('fork specs run from playwright.fork.config.ts and stay out of the upstream configs', () => {
  const specs = read('playwright.fork.config.ts').match(/'\*\*\/[^']+\.spec\.ts'/g) ?? [];
  assert.ok(specs.length > 0);
  for (const spec of specs) {
    assert.ok(existsSync(new URL(`../tests/${spec.slice(4, -1)}`, import.meta.url)), `missing ${spec}`);
    for (const config of ['playwright.config.ts', 'playwright.webkit.config.ts']) assert.ok(!read(config).includes(spec), `${config} lists the fork spec ${spec}`);
  }
});
