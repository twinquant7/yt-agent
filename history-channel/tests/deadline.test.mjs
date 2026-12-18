// Space-priority timing, the hard-stop watchdog (real Windows processes), the history sign-in and the runner's tree kill.
//   node --test tests/deadline.test.mjs
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {nextSpaceStart, startWatchdog, timePlan} from '../tools/deadline.mjs';
import {signIn} from '../tools/daily.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MIN = 60e3;
const t = (iso) => new Date(iso).getTime();

test('next space start: 05:30 and 12:00 UTC, strictly after now', () => {
  assert.equal(nextSpaceStart(t('2026-12-14T03:00:00Z')), t('2026-12-14T05:30:00Z'));
  assert.equal(nextSpaceStart(t('2026-12-14T05:30:00Z')), t('2026-12-14T12:00:00Z'));
  assert.equal(nextSpaceStart(t('2026-12-14T09:00:00Z')), t('2026-12-14T12:00:00Z'));
  assert.equal(nextSpaceStart(t('2026-12-14T15:30:00Z')), t('2026-12-15T05:30:00Z'));
  assert.equal(nextSpaceStart(t('2026-12-31T23:59:00Z')), t('2027-01-01T05:30:00Z'));
});

test('time plan: hard stop 5 min before the next space run, budget min(110, left - 45), skip under 30 min', () => {
  const at0900 = timePlan(t('2026-12-14T09:00:00Z')); // the 14:30 IST history run
  assert.equal(at0900.hardStop, t('2026-12-14T11:55:00Z'));
  assert.equal(at0900.budget, 110 * MIN);
  assert.equal(at0900.skip, false);
  const at1530 = timePlan(t('2026-12-14T15:30:00Z')); // the 21:00 IST history run
  assert.equal(at1530.hardStop, t('2026-12-15T05:25:00Z'));
  assert.equal(at1530.budget, 110 * MIN);
  const late = timePlan(t('2026-12-14T10:40:00Z')); // 75 min left: 30 min of new stages
  assert.equal(late.budget, 30 * MIN);
  assert.equal(late.skip, false);
  assert.equal(timePlan(t('2026-12-14T11:30:00Z')).skip, true); // 25 min left
  assert.equal(timePlan(t('2026-12-14T11:58:00Z')).skip, true); // past the hard stop
  assert.equal(timePlan(t('2026-12-14T11:20:00Z')).budget, 0); // 35 min left: may finish uploads, starts no build stage
});

const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pingsWith = (marker) => execFileSync('powershell', ['-NoProfile', '-Command',
  `@(Get-CimInstance Win32_Process -Filter "Name='PING.EXE'" | Where-Object { $_.CommandLine -like '*${marker}*' }).Count`], {windowsHide: true}).toString().trim();

// The child is started the way the CLI is used (node tools/<entry>.mjs, relative path, from ~/history-channel): it holds a port,
// starts the watchdog on itself and then blocks in a synchronous ping, so no timer inside it could ever fire.
test('watchdog: kills a blocked history process and its children at the hard stop; the lock port frees', {timeout: 90e3}, async () => {
  const port = 47900 + Math.floor(Math.random() * 50);
  const entry = path.join(ROOT, 'tools', `wd-test-${process.pid}.mjs`);
  fs.writeFileSync(entry, `import net from 'node:net';
import {execFileSync} from 'node:child_process';
import {startWatchdog} from './deadline.mjs';
const s = net.createServer().listen(${port}, '127.0.0.1');
await new Promise((r) => s.once('listening', r));
await startWatchdog(Date.now() + 6000);
console.log('ready');
execFileSync('ping', ['-n', '40', '127.0.0.${port % 200 + 2}'], {stdio: 'ignore'});
`);
  try {
    const child = spawn(process.execPath, [path.relative(ROOT, entry)], {cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true});
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => String(d).includes('ready') && resolve());
      child.once('exit', (c) => reject(new Error(`child exited early (${c})`)));
    });
    assert.equal(await portFree(port), false);
    const exited = new Promise((r) => child.once('exit', r));
    const t0 = Date.now();
    let killedByTest = false;
    const timer = setTimeout(() => ((killedByTest = true), child.kill()), 30e3); // the test itself never leaves a process behind
    await exited;
    clearTimeout(timer);
    assert.equal(killedByTest, false, 'the watchdog did not stop the child; the test had to');
    assert.ok(Date.now() - t0 < 15e3, `stopped after ${Date.now() - t0} ms`);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(await portFree(port), true);
    assert.equal(pingsWith(`127.0.0.${port % 200 + 2}`), '0');
  } finally {
    fs.rmSync(entry, {force: true});
  }
});

test('watchdog: stop() ends it; a wrong start time (as for a reused PID) makes it refuse to guard, so the work does not start', {timeout: 90e3}, async () => {
  const w = await startWatchdog(Date.now() + 60 * MIN);
  assert.equal(alive(w.pid), true);
  w.stop();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(alive(w.pid), false);
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {stdio: 'ignore', windowsHide: true});
  try {
    await assert.rejects(startWatchdog(Date.now() + 1000, {pid: sleeper.pid, startedAt: Date.now() - 3600e3, readyTimeout: 15e3}), /did not confirm/);
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(alive(sleeper.pid), true); // nothing was killed
  } finally {
    sleeper.kill();
  }
});

// A history process that dies early (crash, or killed) while a child runs: the watchdog removes the orphan and exits; it does
// not wait for the hard stop. A process that is not a recorded child (the unrelated ping here) is never touched.
test('watchdog: children of a history process that dies right after starting them are removed; unrelated processes are not', {timeout: 90e3}, async () => {
  const marker = `127.0.0.${Math.floor(Math.random() * 200) + 2}`;
  const other = `127.0.0.${(Number(marker.split('.')[3]) % 200) + 3}`;
  const unrelated = spawn('ping', ['-n', '40', other], {stdio: 'ignore', windowsHide: true});
  const entry = path.join(ROOT, 'tools', `wd-orphan-${process.pid}.mjs`);
  fs.writeFileSync(entry, `import {spawn} from 'node:child_process';
import {startWatchdog} from './deadline.mjs';
const w = await startWatchdog(Date.now() + 3600e3);
const ping = spawn('ping', ['-n', '60', '${marker}'], {stdio: 'ignore'});
console.log('ready ' + w.pid + ' ' + ping.pid);
setInterval(() => {}, 1000);
`);
  try {
    const child = spawn(process.execPath, [path.relative(ROOT, entry)], {cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true});
    const [wpid, pingPid] = await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => /ready (\d+) (\d+)/.test(String(d)) && resolve(String(d).match(/ready (\d+) (\d+)/).slice(1).map(Number)));
      child.once('exit', (c) => reject(new Error(`child exited early (${c})`)));
    });
    assert.equal(alive(pingPid), true);
    child.kill(); // the history process dies right after starting the ping, which would keep running as an orphan
    const until = Date.now() + 30e3;
    while (pingsWith(marker) !== '0' && Date.now() < until) await new Promise((r) => setTimeout(r, 1000));
    assert.equal(pingsWith(marker), '0', 'the orphaned ping is still running');
    for (const end = Date.now() + 15e3; alive(wpid) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 500));
    assert.equal(alive(wpid), false, 'the watchdog should exit after cleaning up');
    assert.equal(pingsWith(other), '1', 'an unrelated process was touched');
  } finally {
    fs.rmSync(entry, {force: true});
    unrelated.kill();
    execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='PING.EXE'" | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], {windowsHide: true});
  }
});

test('runner timeout: Stop-Tree from run.ps1 kills node, cmd and the ping grandchild, and waits until they are gone', {timeout: 90e3}, () => {
  const marker = `127.0.0.${Math.floor(Math.random() * 200) + 2}`;
  const ps1 = fs.readFileSync(path.join(ROOT, 'run.ps1'), 'utf8');
  const fns = ps1.slice(ps1.indexOf('# The process and all its descendants'), ps1.indexOf('function Show-Toast'));
  const script = path.join(os.tmpdir(), `stoptree-${process.pid}.ps1`);
  fs.writeFileSync(script, `${fns}
$p = Start-Process -FilePath node -ArgumentList '-e', '"require(''child_process'').execSync(''cmd /c ping -n 60 ${marker}'')"' -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 3
$left = Stop-Tree $p.Id
"left=$left"
`);
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {windowsHide: true, timeout: 80e3}).toString();
    assert.match(out, /left=0/);
    assert.equal(pingsWith(marker), '0');
  } finally {
    fs.rmSync(script, {force: true});
  }
});

test('runner cleanup: only node/python from exactly this folder, older than the longest run + 30 min, count as leftovers', {timeout: 60e3}, () => {
  const ps1 = fs.readFileSync(path.join(ROOT, 'run.ps1'), 'utf8');
  const fn = ps1.slice(ps1.indexOf('# Test-Leftover start'), ps1.indexOf('# Test-Leftover end'));
  assert.match(fn, /function Test-Leftover/);
  const script = path.join(os.tmpdir(), `leftover-${process.pid}.ps1`);
  const proc = (name, cmd, minutesAgo) => `([pscustomobject]@{Name='${name}'; CommandLine='${cmd}'; CreationDate=(Get-Date).AddMinutes(-${minutesAgo})})`;
  // $limitMinutes is tiny here (a run that started late): it must not shorten the leftover age.
  fs.writeFileSync(script, `$root = 'C:\\x\\history-channel'
$maxLimitMinutes = 140
$limitMinutes = 1
${fn}
@(
  (Test-Leftover ${proc('node.exe', 'node C:\\x\\history-channel\\tools\\daily.mjs', 171)}),
  (Test-Leftover ${proc('node.exe', 'node C:\\x\\history-channel\\tools\\daily.mjs --approve v', 60)}),
  (Test-Leftover ${proc('python.exe', 'python C:\\x\\history-channel-copy\\a.py', 300)}),
  (Test-Leftover ${proc('cmd.exe', 'cmd /c C:\\x\\history-channel\\run.ps1', 300)}),
  (Test-Leftover ${proc('python.exe', 'python C:\\x\\history-channel\\tools\\x.py', 200)})
) -join ','
`);
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {windowsHide: true, timeout: 50e3}).toString().trim();
    assert.equal(out, 'True,False,False,False,True');
  } finally {
    fs.rmSync(script, {force: true});
  }
});

test('sign-in: refused for the other channels or a different channel; the old token and config stay untouched', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-'));
  const tokens = path.join(root, 'tokens.json');
  fs.writeFileSync(tokens, 'OLD');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({autoPublish: false}));
  const auth = async (tmp) => fs.writeFileSync(tmp, 'NEW');
  for (const id of ['UCIG5mPvXWQoxdPBCz3gKu5A']) {
    await assert.rejects(signIn({root, tokens, auth, whoAmI: async () => ({id, snippet: {title: 'x'}})}), /run --sign-in again/);
    assert.equal(fs.readFileSync(tokens, 'utf8'), 'OLD');
  }
  await assert.rejects(signIn({root, tokens, auth: async () => {
    throw new Error('closed the browser');
  }, whoAmI: async () => null}), /closed the browser/);
  assert.equal(fs.readFileSync(tokens, 'utf8'), 'OLD');
  const me = await signIn({root, tokens, auth, whoAmI: async () => ({id: 'UChistory', snippet: {title: 'History For Real'}})});
  assert.equal(me.id, 'UChistory');
  assert.equal(fs.readFileSync(tokens, 'utf8'), 'NEW');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')).channelId, 'UChistory');
  fs.writeFileSync(tokens, 'KEEP');
  await assert.rejects(signIn({root, tokens, auth, whoAmI: async () => ({id: 'UCother', snippet: {title: 'Other'}})}), /not the recorded channel/);
  assert.equal(fs.readFileSync(tokens, 'utf8'), 'KEEP');
  assert.deepEqual(fs.readdirSync(root).sort(), ['config.json', 'tokens.json']); // no temp token left behind
  // The config cannot be written (a folder sits where its temp file goes): the token that was there comes back.
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({autoPublish: false}));
  fs.mkdirSync(path.join(root, `config.json.${process.pid}.tmp`));
  await assert.rejects(signIn({root, tokens, auth, whoAmI: async () => ({id: 'UChistory', snippet: {title: 'History For Real'}})}));
  assert.equal(fs.readFileSync(tokens, 'utf8'), 'KEEP');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')).channelId, undefined);
  assert.ok(!fs.readdirSync(root).some((f) => /before-sign-in|signing-in/.test(f)));
});
