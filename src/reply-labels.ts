/** The labels a reply opens its blocks with (Andamento, Falta, Prova…), as `data-reply-label` ids for styles. */
const LABELS: Record<string, string> = { Andamento: 'andamento', Resultado: 'resultado', 'Com você': 'com-voce', Pronto: 'pronto', Falta: 'falta', Lembrete: 'lembrete', Prova: 'prova', 'Sessão': 'sessao' };
const LABEL = new RegExp(`^(${Object.keys(LABELS).join('|')}):`);
const REPORT = /(?<![\w.~:/\\-])(?:[A-Za-z]:[\\/]|\/(?!\/))[^\s`'"<>|*?]+?\.(?:html?|pdf|png|jpe?g|svg|webp)(?!\w|\.\w)/gi;

export function replyLabel(text: string): string {
  const match = LABEL.exec(text.trimStart());
  return match ? LABELS[match[1]] : '';
}

/** Absolute paths to viewable reports in a block's text, at most three. */
export function reportPaths(text: string): string[] {
  return [...new Set(text.match(REPORT) ?? [])].slice(0, 3);
}

/** Marks each paragraph that opens with a label; only changed attributes are written (live replies re-run this). */
export function decorateReplyLabels(root: ParentNode): void {
  for (const paragraph of root.querySelectorAll<HTMLElement>('p')) {
    const id = replyLabel(paragraph.textContent ?? '');
    if ((paragraph.dataset.replyLabel ?? '') === id) continue;
    if (id) paragraph.dataset.replyLabel = id; else delete paragraph.dataset.replyLabel;
  }
}

/** A saved reply's Prova block gets an Open button for each report it cites. */
export function decorateReportButtons(root: ParentNode): void {
  for (const block of root.querySelectorAll<HTMLElement>('p[data-reply-label="prova"]')) {
    if (block.querySelector('.reply-report')) continue;
    for (const path of reportPaths(block.textContent ?? '')) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'reply-report'; button.dataset.reportPath = path;
      button.textContent = /\.html?$/i.test(path) ? 'Open report' : 'Open file';
      button.title = path;
      block.append(' ', button);
    }
  }
}

let installed = false;
export function installReportButtons(open: (path: string) => Promise<unknown>, report: (error: unknown) => void): void {
  if (installed) return;
  installed = true;
  document.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>('.reply-report') : null;
    if (!button?.dataset.reportPath) return;
    event.preventDefault();
    open(button.dataset.reportPath).catch(report);
  });
}
