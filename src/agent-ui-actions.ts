import { call, subscribe } from './bridge';

export const TASK_NOT_VISIBLE = '[TASK_NOT_VISIBLE] Open this task before using its app or browser tools. Use a local file or a supported headless check if available. Retry only after the task is visible.';

export interface AgentUiAction { requestId: string; sessionId: string; action: string; args: Record<string, unknown>; }
export async function connectAgentUiActions(activeTask: () => string, perform: (request: AgentUiAction) => Promise<unknown>): Promise<() => void> {
  // Serialize visible actions: simultaneous agents cannot race the same browser.
  let queue = Promise.resolve();
  return subscribe('agent-ui-action', (request: AgentUiAction) => {
    queue = queue.catch(() => {}).then(async () => {
      try {
        if (activeTask() !== request.sessionId) throw new Error(TASK_NOT_VISIBLE);
        if (!await call<boolean>('agent_ui_request_active', { requestId: request.requestId })) return;
        if (activeTask() !== request.sessionId) throw new Error(TASK_NOT_VISIBLE);
        const result = await perform(request);
        await call('resolve_agent_ui_action', { requestId: request.requestId, result });
      } catch (error) {
        await call('resolve_agent_ui_action', { requestId: request.requestId, error: String(error) }).catch(() => {});
      }
    });
  });
}
