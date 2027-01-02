import type { SubagentActivity } from './types.ts';

const KEPT = 120;
const AT_ONCE = 8;
type Listed = Omit<SubagentActivity, 'tools'> & { tools?: SubagentActivity['tools'] };
const active = (row: Listed): boolean => row.status === 'running' || row.status === 'waiting';

export function createTurnAgents(host: { list(sessionId: string): Promise<Listed[]>; full(sessionId: string, agentId: string): Promise<SubagentActivity | null> }) {
  let owner = '', listed = false, doubts = 0, known = new Map<string, SubagentActivity>();
  const own = (sessionId: string): void => { if (owner !== sessionId) { owner = sessionId; listed = false; known = new Map(); } };

  async function load(sessionId: string, since: number): Promise<SubagentActivity[]> {
    own(sessionId);
    if (listed) return [...known.values()];
    const cache = known, doubt = doubts, rows = await host.list(sessionId);
    const behind = (row: Listed): boolean => { const saved = cache.get(row.id); return !saved || saved.updatedAt < row.updatedAt || (saved.updatedAt === row.updatedAt && saved.status !== row.status); };
    const wanted = rows.filter(row => behind(row) && (active(row) || row.updatedAt >= since)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, KEPT);
    for (let start = 0; start < wanted.length; start += AT_ONCE) {
      await Promise.all(wanted.slice(start, start + AT_ONCE).map(async row => {
        const full = await host.full(sessionId, row.id);
        if (full && behind(row)) cache.set(row.id, full);
      }));
    }
    for (const row of rows) if (!cache.has(row.id)) cache.set(row.id, { ...row, tools: row.tools ?? [] });
    if (cache === known && doubt === doubts) listed = true;
    return [...cache.values()];
  }

  return {
    load,
    receive(sessionId: string, value: unknown): void {
      if (sessionId !== owner || !value || typeof value !== 'object') return;
      const agent = value as SubagentActivity & { partial?: boolean };
      if (typeof agent.id !== 'string' || agent.partial || !Array.isArray(agent.tools)) { listed = false; doubts++; }
      else known.set(agent.id, agent);
    },
    stale(sessionId: string): void { if (sessionId === owner) { listed = false; doubts++; } },
  };
}
