import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const hooks = resolve(import.meta.dirname, '../src-tauri/windows/hooks.nsh');
const makensis = [process.env.MAKENSIS, join(process.env.LOCALAPPDATA ?? '', 'tauri/NSIS/makensis.exe'), 'C:/Program Files (x86)/NSIS/makensis.exe']
  .find(path => path && existsSync(path));

test('the installer is configured to run the hook', () => {
  const config = JSON.parse(readFileSync(resolve(import.meta.dirname, '../src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(config.bundle.windows.nsis.installerHooks, 'windows/hooks.nsh');
});

const holdImage = (path, mutexName) => `
${mutexName ? `$instance = New-Object Threading.Mutex($false, '${mutexName}')` : ''}
$code = @'
[DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr CreateFileMapping(IntPtr file, IntPtr attributes, uint protect, uint high, uint low, IntPtr name);
'@
$native = Add-Type -MemberDefinition $code -Name Native -Namespace Hold -PassThru
$file = [IO.File]::Open('${path}', 'Open', 'Read', 'ReadWrite,Delete')
$section = $native::CreateFileMapping($file.SafeFileHandle.DangerousGetHandle(), [IntPtr]::Zero, 0x1000002, 0, 0, [IntPtr]::Zero)
$file.Dispose()
if ($section -eq [IntPtr]::Zero) { exit 1 }
[Console]::Out.WriteLine('held')
Start-Sleep -Seconds 120
`;

const skip = process.platform !== 'win32' || !makensis;

const mutex = `pandacode-hooks-test-${process.pid}`;

function harness(body) {
  const dir = mkdtempSync(join(tmpdir(), 'pandacode-hooks-'));
  const target = join(dir, 'pandacode.exe');
  copyFileSync(join(process.env.SystemRoot, 'System32/PING.EXE'), target);
  writeFileSync(join(dir, 'new.bin'), 'new build');
  writeFileSync(join(dir, 'harness.nsi'), [
    'Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent', '!include LogicLib.nsh',
    `!define PANDACODE_INSTANCE_MUTEX "${mutex}"`, `!include "${hooks}"`,
    '!define MAINBINARYNAME "pandacode"', '!define PRODUCTNAME "PandaCode"',
    `OutFile "${join(dir, 'setup.exe')}"`, `InstallDir "${dir}"`,
    'Section', 'SetOutPath $INSTDIR', ...body(dir), 'SectionEnd',
  ].join('\r\n'));
  execFileSync(makensis, ['/V2', join(dir, 'harness.nsi')], { stdio: 'pipe' });
  const setup = () => { try { execFileSync(join(dir, 'setup.exe'), ['/S'], { timeout: 60_000 }); } catch {} };
  return { dir, target, setup };
}

const aside = dir => readdirSync(dir).filter(name => name.startsWith('pandacode.exe.preso-'));

async function hold(target, mutexName) {
  const holder = spawn('powershell', ['-NoProfile', '-Command', holdImage(target, mutexName)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((done, fail) => { holder.stdout.once('data', done); holder.once('exit', code => fail(new Error(`holder exited ${code}`))); });
  assert.throws(() => writeFileSync(target, 'x'), 'the held image must refuse writes, or this proves nothing');
  return holder;
}

async function cleanup(child, dir) {
  child?.kill();
  await new Promise(done => setTimeout(done, 500));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

test('an exe image held by a dead process is renamed aside and the new exe is written', { skip }, async () => {
  const { dir, target, setup } = harness(dir => ['!insertmacro NSIS_HOOK_PREINSTALL', `File "/oname=pandacode.exe" "${join(dir, 'new.bin')}"`]);
  let holder;
  try {
    writeFileSync(join(dir, 'pandacode.exe.preso-old'), 'left by an earlier update');
    holder = await hold(target);
    setup();
    assert.equal(readFileSync(target, 'utf8'), 'new build');
    assert.equal(aside(dir).length, 1);
    assert.notEqual(aside(dir)[0], 'pandacode.exe.preso-old');
  } finally {
    await cleanup(holder, dir);
  }
});

test('before the reinstall page, a held exe becomes a writable copy the old uninstaller can delete', { skip }, async () => {
  const { dir, target, setup } = harness(() => ['Call PandacodeFreeHeldExe']);
  let holder;
  try {
    const before = readFileSync(target);
    holder = await hold(target);
    setup();
    assert.deepEqual(readFileSync(target), before);
    assert.equal(aside(dir).length, 1);
    writeFileSync(target, 'writable');
  } finally {
    await cleanup(holder, dir);
  }
});

test('before the reinstall page, a running app is left where it is', { skip }, async () => {
  const { dir, target, setup } = harness(() => ['Call PandacodeFreeHeldExe']);
  let running;
  try {
    running = await hold(target, mutex);
    setup();
    assert.deepEqual(aside(dir), []);
  } finally {
    await cleanup(running, dir);
  }
});
