import type { SubagentActivity, ToolActivity } from './types.ts';

export type WorkState = 'waiting' | 'running' | 'failed' | 'rejected' | 'early' | 'stopped' | 'approved' | 'done';
export type Work = { id: string; name: string; state: WorkState; startedAt: number; updatedAt: number; text: string; asked: boolean; doing: string };

const TEXT_LIMIT = 180;
const READ_LIMIT = 2000;
const LABEL = /^[\s#>*_-]*(?:final\s+)?(?:veredito|verdict|resultado|result)(?:\s+final)?\b[\s:*_—–-]*/i;
const VERDICT = /^[\s#>*_-]*((?:N[ÃA]O|NOT)\s+AP(?:PROV|RO?[VP])\w*|APROVADO|APROVADA|APPROVED|REPROVADO|REPROVADA|REPROVA|REJECTED)\b/i;
const TURN_LIMIT = /\bstopped at its \d+-turn limit before finishing\b/;
const STEPS: readonly [RegExp, string][] = [
  [/\bgit push\b|\bgh pr create\b/, 'Sending the code'], [/\bgit commit\b/, 'Saving the code'],
  [/\b(?:playwright|vitest|pytest|jest)\b|\b(?:npm|pnpm|yarn|dotnet|cargo|node|go)\b[^|;&]*[ :-]-?test\b/, 'Running tests'],
  [/\btsc\b|\b(?:npm|pnpm|yarn|dotnet|cargo)\b[^|;&]*\bbuild\b/, 'Building'],
  [/\b(?:rg|grep|find|cat|sed -n|git (?:diff|log|show|status))\b/, 'Reading the code'],
];
const live = (status: string): boolean => status === 'running' || status === 'waiting';
const suffix = (id: string): string => id.slice(id.indexOf(':') + 1);
const unnamed = (name: string): boolean => !name.trim() || /^(?:sub)?agent$/i.test(name.trim());
const key = (name: string): string => name.trim().toLowerCase();

export function agentReport(response: string): string {
  const text = response.trim();
  return /^Async agent launched/.test(text) || /^\{"success":/.test(text) ? '' : text;
}

export function plainLine(text: string): string {
  const flat = text.trim().slice(0, READ_LIMIT)
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1')
    .replace(/(^|[\s(`'"*])((?:[A-Za-z]:|~|\.{1,2})?[\w.@-]*(?:[\\/][\w.@[\]-]+)+)/g, (whole, lead: string, path: string) => {
      const file = path.split(/[\\/]/).pop()!.replace(/[.]+$/, '');
      return /^(?:[A-Za-z]:|~|\.{0,2}[\\/])/.test(path) || /\.[a-z]\w{0,5}$/i.test(file) ? lead + file + (/[.]+$/.exec(path)?.[0] ?? '') : whole;
    })
    .replace(/[,(]?[ \t]*(?:\b(?:(?:no|on|at|in|em) )?(?:commit|sha(?: final)?):?[ \t]+)?`?\b(?=[0-9a-f]{0,39}\d)(?=[0-9a-f]{0,39}[a-f])[0-9a-f]{7,40}\b`?\)?/gi, '')
    .replace(/^\s*(?:#{1,6}|[-*+>]|\d+\.)\s+/gm, '').replace(/[`*]/g, '').replace(/\|?\s*\bCOMMIT:\s*(?=\||$|\n)/g, '')
    .replace(/\s+/g, ' ').replace(/\s+([.,;:])/g, '$1').replace(/;,/g, ',')
    .replace(/^(?:[\s.,:;|)-]+|P\d \d+\b|(?:IMPORTANTES?|CRITICOS?|IMPORTANT|CRITICAL):(?!\s*\d+(?:\s|$))(?:\s*\d+\.)?|\p{L}+ \((?:(?:confiança|confidence) \d+|n[ãa]o|no)\):)+/iu, '').trim().replace(/^\p{Ll}/u, letter => letter.toUpperCase());
  if (flat.length <= TEXT_LIMIT) return flat;
  const cut = flat.slice(0, TEXT_LIMIT), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return end > TEXT_LIMIT / 3 ? cut.slice(0, end + 1).replace(/;$/, '.') : cut.replace(/\s+\S*$/, '') + '…';
}

const ruled = (part: string): RegExpExecArray | null => {
  const text = part.replace(LABEL, ''), found = VERDICT.exec(text);
  if (!found) return null;
  return text !== part || found[1] === found[1].toUpperCase() || /^[\s*_]*(?:[.:!,]|$)/.test(text.slice(found[0].length)) ? found : null;
};
const paragraphs = (text: string): string[] => text.split(/\n{2,}|\n(?=#|[*_]*(?:final\s+)?(?:veredito|verdict)\b)|(?<=(?:^|\n)#[^\n]*)\n/i).map(part => part.trim()).filter(part => part && (!/^#{1,6}\s/.test(part) || ruled(part)));

function stepOf({ name, input }: ToolActivity): string {
  const path = /"(?:file_path|path)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input)?.[1]?.split(/[\\/]/).filter(Boolean).pop();
  if (path) return `${/^(?:edit|multiedit|write)$/i.test(name) ? 'Editing' : 'Reading'} ${path}`;
  const command = (/"command"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(input.slice(0, READ_LIMIT))?.[1] ?? '');
  return STEPS.find(([pattern]) => pattern.test(command))?.[1] ?? '';
}

function latestTool(tools: readonly ToolActivity[]): string {
  const told = tools.slice(-5).map(tool => /"description"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(tool.input)?.[1]).filter(Boolean).pop();
  if (told) return plainLine(told.replace(/\\(.)/g, '$1'));
  return tools.slice(-5).map(stepOf).filter(Boolean).pop() ?? '';
}

export function turnWork(agents: readonly SubagentActivity[], tools: readonly ToolActivity[], since: number): Work[] {
  const names = new Map<string, string>();
  for (const agent of agents) if (!unnamed(agent.name)) names.set(suffix(agent.id), agent.name.trim());
  const launched = new Map<string, string>(), messaged = new Map<string, string>(), asked = new Map<string, string>();
  for (const tool of tools) {
    const own = suffix(tool.id);
    const target = /\bagentId: (\w+)/.exec(tool.output)?.[1];
    if (target) launched.set(target, own);
    const resumed = /"resumedAgentId":"(\w+)"/.exec(tool.output)?.[1];
    if (!resumed) continue;
    messaged.set(own, resumed);
    const message = /"message"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(tool.input)?.[1];
    if (message) asked.set(own, message.replace(/\\n/g, '\n').replace(/\\(.)/g, '$1'));
  }
  const rounds = agents.filter(agent => live(agent.status) || Math.max(agent.startedAt, agent.updatedAt) >= since)
    .slice().sort((a, b) => a.startedAt - b.startedAt || a.updatedAt - b.updatedAt);
  const groups: { name: string; ids: Set<string>; rounds: SubagentActivity[] }[] = [];
  for (const agent of rounds) {
    const own = suffix(agent.id), name = names.get(own) ?? '';
    const resumed = messaged.get(own) ?? /^\{"success":.*?"resumedAgentId":"(\w+)"/.exec(agent.response.trim())?.[1];
    const first = resumed ? launched.get(resumed) ?? resumed : own;
    const bare = !agent.tools.length && !agentReport(agent.response) && !agent.prompt;
    const group = groups.find(item => item.ids.has(first) || item.ids.has(own))
      ?? (name && bare ? groups.filter(item => key(item.name) === key(name)).pop() : undefined)
      ?? (name && !resumed ? groups.find(item => key(item.name) === key(name) && item.rounds.every(round => !round.tools.length && !agentReport(round.response) && !round.prompt)) : undefined);
    if (group) { group.rounds.push(agent); group.ids.add(own).add(first); group.name ||= name; }
    else groups.push({ name, ids: new Set([own, first]), rounds: [agent] });
  }
  return groups.map(({ name, rounds }) => {
    const last = rounds.at(-1)!;
    const told = rounds.filter(round => agentReport(round.response)).sort((a, b) => a.updatedAt - b.updatedAt).at(-1);
    const acting = rounds.filter(round => round.tools.length).sort((a, b) => a.updatedAt - b.updatedAt).at(-1);
    const report = agentReport(told?.response ?? ''), parts = paragraphs(report.replace(/^NOTE:.*$/gm, ''));
    const judged = parts.map(part => Boolean(ruled(part))).lastIndexOf(true);
    const ruling = judged < 0 ? '' : parts[judged].replace(LABEL, ''), verdict = VERDICT.exec(ruling)?.[1].toUpperCase();
    const running = live(last.status);
    const state: WorkState = running ? last.status as 'running' | 'waiting' : last.status === 'failed' ? 'failed' : last.status === 'stopped' ? 'stopped'
      : TURN_LIMIT.test(report) ? 'early' : verdict ? /^(?:APRO|APPR)/.test(verdict) ? 'approved' : 'rejected' : 'done';
    const outcome = judged < 0 ? parts.find(part => /^(?:\*\*|[-*\d])/.test(part)) ?? parts.slice().sort((a, b) => b.length - a.length)[0] ?? ''
      : [ruling.replace(VERDICT, ''), ...parts.slice(judged + 1, judged + 2)].filter((part, index, all) => !index || plainLine(all[0]).length < 20).join(' ');
    const order = asked.get(suffix(last.id)), said = order === undefined ? parts.at(-1) : undefined;
    const open = (running ? acting ?? told : told ?? acting) ?? last;
    return { id: open.id, name: name || plainLine((asked.get(suffix(last.id)) ?? last.prompt).split('\n')[0]).slice(0, 60) || 'Agent', state, startedAt: running ? last.startedAt : rounds[0].startedAt, updatedAt: Math.max(...rounds.map(round => round.updatedAt)),
      asked: running && said === undefined,
      text: plainLine(running ? said ?? order ?? last.prompt : outcome), doing: running ? latestTool(acting?.tools ?? []) : '' };
  });
}
