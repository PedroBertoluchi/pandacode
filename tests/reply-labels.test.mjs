import test from 'node:test';
import assert from 'node:assert/strict';

const { replyLabel, reportPaths } = await import('../src/reply-labels.ts');

test('a block that opens with a reply label gets its id; text elsewhere does not', () => {
  assert.equal(replyLabel('Falta: o build (ninguém, parado)'), 'falta');
  assert.equal(replyLabel('  Com você: aprove o envio'), 'com-voce');
  assert.equal(replyLabel('Sessão: pode fechar'), 'sessao');
  assert.equal(replyLabel('O que Falta: nada'), '');
  assert.equal(replyLabel('Faltam dois testes'), '');
});

test('report paths are absolute, viewable and at most three', () => {
  assert.deepEqual(reportPaths('Prova: C:/Users/x/.provas/a/relatorio.html e Stack: TS'), ['C:/Users/x/.provas/a/relatorio.html']);
  assert.deepEqual(reportPaths('Prova: C:\\p\\shot.PNG, /Users/x/r.pdf.'), ['C:\\p\\shot.PNG', '/Users/x/r.pdf']);
  assert.deepEqual(reportPaths('relative/report.html and C:/tool.exe and C:/x/page.html.bak'), []);
  assert.deepEqual(reportPaths('Prova: //host/share/x.html and \\\\host\\share\\y.html'), []);
  assert.equal(reportPaths('/a.png /b.png /c.png /d.png').length, 3);
});
