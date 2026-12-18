// The space channel has priority on this laptop. Every history entry point that builds or uploads runs through guarded():
//   - it stops 5 min before the next space run (05:30 or 12:00 UTC, the space task's start times): too little time -> no start;
//   - new stages start only within the budget: min(110 min, hard stop - now - 45 min);
//   - it waits (up to 30 min, within the hard stop) for a running space job, holds the space lock while it works, then its own;
//   - an independent watchdog process kills the whole history process tree at the hard stop, even if Node is blocked in
//     ffmpeg or a synchronous call. Stages are resumable, so a killed stage is redone on the next run.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {BANYAN, log} from './media.mjs';

const MIN = 60e3;
export const SPACE_STARTS_UTC = [[5, 30], [12, 0]];
export const STOP_BEFORE = 5 * MIN, MIN_LEFT = 30 * MIN, MAX_BUDGET = 110 * MIN, STAGE_MARGIN = 45 * MIN, SPACE_WAIT = 30 * MIN;

// The next space start strictly after now (ms).
export function nextSpaceStart(now) {
  const d = new Date(now);
  for (let day = 0; day <= 1; day++) {
    for (const [h, m] of SPACE_STARTS_UTC) {
      const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + day, h, m);
      if (t > now) return t;
    }
  }
  throw new Error('unreachable');
}

// {hardStop, budget, skip}: budget is for starting new stages, counted from now.
export function timePlan(now) {
  const hardStop = nextSpaceStart(now) - STOP_BEFORE;
  const left = hardStop - now;
  return {hardStop, left, skip: left < MIN_LEFT, budget: Math.max(0, Math.min(MAX_BUDGET, left - STAGE_MARGIN))};
}

// Starts a hidden PowerShell watchdog (not in this process tree, so a tree kill cannot hit it) for process `pid`:
//   - it confirms `pid` is the process that started at `startedAt` (a reused PID never matches), opens it, and puts it in a
//     new Windows Job Object. Every process it starts from then on (ffmpeg, ffprobe, claude, their children) joins the job by
//     itself, with no polling gap. Only then does it report ready; startWatchdog waits for that and throws if it does not come
//     (fail closed: no guarded work without a hard stop);
//   - at hardStop, or as soon as the process ends (normally or by a crash), it terminates the job: the process and every
//     descendant still running. Nothing outside the job is ever touched. Killing the watchdog itself leaves the job alone.
// Returns {pid, stop()}.
export async function startWatchdog(hardStop, {pid = process.pid, startedAt = Date.now() - process.uptime() * 1000, readyTimeout = 45e3} = {}) {
  const ready = path.join(os.tmpdir(), `history-watchdog-${pid}-${Date.now()}.ready`);
  const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class HistJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateJobObject(IntPtr job, uint code);
}
'@
$t = ${Number(pid)}
$approx = [DateTime]::Parse('${new Date(startedAt).toISOString()}').ToUniversalTime()
$deadline = [DateTime]::Parse('${new Date(hardStop).toISOString()}').ToUniversalTime()
$p = [System.Diagnostics.Process]::GetProcessById($t)
if ([Math]::Abs(($p.StartTime.ToUniversalTime() - $approx).TotalSeconds) -gt 20) { exit 3 }
$job = [HistJob]::CreateJobObject([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { exit 4 }
if (-not [HistJob]::AssignProcessToJobObject($job, $p.Handle)) { exit 5 }
Set-Content -LiteralPath '${ready}' -Value 'ok'
$left = ($deadline - [DateTime]::UtcNow).TotalMilliseconds
$ended = $p.WaitForExit([int][Math]::Max(0, [Math]::Min($left, 2147483647)))
[HistJob]::TerminateJobObject($job, 1) | Out-Null
`;
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  // A short-lived launcher starts the watchdog and exits, so the watchdog's parent is gone and taskkill /T never includes it.
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `(Start-Process powershell -WindowStyle Hidden -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}').Id`],
  {windowsHide: true, timeout: 60e3}).toString().trim();
  const watchdogPid = Number(out);
  const stop = () => {
    try {
      process.kill(watchdogPid);
    } catch {}
  };
  if (!Number.isInteger(watchdogPid) || watchdogPid <= 0) throw new Error(`watchdog did not start (${out})`);
  for (const until = Date.now() + readyTimeout; !fs.existsSync(ready); ) {
    if (Date.now() > until) {
      stop();
      throw new Error('watchdog did not confirm it is guarding this process; not starting');
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  fs.rmSync(ready, {force: true});
  return {pid: watchdogPid, stop};
}

// Runs fn({budget, hardStop}) under the time plan, the watchdog and both locks. Returns undefined when skipped.
export async function guarded(name, fn, {now = Date.now} = {}) {
  const plan = timePlan(now());
  if (plan.skip) {
    log(`${name}: only ${Math.round(plan.left / MIN)} min until 5 min before the next space run; not starting`);
    return;
  }
  // The watchdog is not stopped when fn ends: it exits on its own once this process has, after removing any orphaned children.
  await startWatchdog(plan.hardStop);
  const {withLock, PORTS} = await import(pathToFileURL(path.join(BANYAN, 'tools', 'agent-lib.mjs')));
  const wait = Math.max(0, Math.min(SPACE_WAIT, plan.hardStop - now() - MIN_LEFT));
  return withLock(PORTS.space, () => withLock(PORTS.history, async () => {
    const p = timePlan(now()); // the wait for the space job used part of the time
    if (p.skip || p.hardStop !== plan.hardStop) return log(`${name}: too little time left before the next space run; not starting`);
    log(`${name}: budget ${Math.round(p.budget / MIN)} min, hard stop ${new Date(p.hardStop).toISOString()}`);
    return fn({budget: p.budget, hardStop: p.hardStop});
  }), {waitMinutes: wait / MIN});
}

// checkpoint(stage) for the make/short CLIs: throws once the budget is used up.
export function budgetCheckpoint(budget, started = Date.now()) {
  return (stage) => {
    if (Date.now() - started > budget) throw new Error(`time budget used up before the ${stage} step (space channel has priority)`);
  };
}
