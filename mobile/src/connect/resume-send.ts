type StageReply = { sessionId: string; stage: string; running: boolean };
type StageCall = (method: 'thread.goal' | 'thread.setStage', params: { sessionId: string; stage?: 'review' }) => Promise<StageReply>;

export async function sendExisting<T>(sessionId: string, sendId: string, send: (id: string) => Promise<T>, stage: StageCall): Promise<T> {
  try {
    return await send(sendId);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'Restore or reopen the task and stop its agent before starting it.') throw error;
    const check = async (reopen: boolean) => {
      try {
        return await (reopen ? stage('thread.setStage', { sessionId, stage: 'review' }) : stage('thread.goal', { sessionId }));
      } catch (cause) {
        throw new Error(`Could not reopen this task. ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    };
    const before = await check(false);
    if (before?.sessionId !== sessionId || before.running !== false || before.stage !== 'completed') throw error;
    const after = await check(true);
    if (after?.sessionId !== sessionId || after.running !== false || after.stage !== 'review') throw error;
    return send(sendId);
  }
}
