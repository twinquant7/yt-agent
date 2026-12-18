# History For Real runner, called by Task Scheduler through run-hidden.vbs (no window), twice a day (14:30 and 21:00 IST):
# each run finishes unfinished uploads, then fills every open slot in the next 72 hours (tools/daily.mjs).
# Keeps the PC awake while it works and has a time limit, so a frozen run is stopped and reported instead of blocking the next one.
# The toast reads last-run.json, the summary daily.mjs writes at the end of every run.
$root = $PSScriptRoot
$logDir = Join-Path $root 'runs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir "$(Get-Date -Format 'yyyy-MM-dd_HHmm').log"
# Never later than 5 min before the next space run (05:30 or 12:00 UTC), and at most 140 min (daily.mjs budget: 110 min).
$nowUtc = [DateTime]::UtcNow
$nextSpace = @(0, 1 | ForEach-Object { $d = $nowUtc.Date.AddDays($_); $d.AddHours(5).AddMinutes(30); $d.AddHours(12) }) |
    Where-Object { $_ -gt $nowUtc } | Sort-Object | Select-Object -First 1
$maxLimitMinutes = 140
$limitMinutes = [int][Math]::Max(1, [Math]::Min($maxLimitMinutes, ($nextSpace.AddMinutes(-5) - $nowUtc).TotalMinutes))

# The process and all its descendants (recorded before killing, so grandchildren of a dead parent are still found).
function Get-Tree([int]$rootPid) {
    $all = Get-CimInstance Win32_Process
    $tree = @($all | Where-Object { $_.ProcessId -eq $rootPid })
    $queue = [System.Collections.Generic.Queue[int]]::new(); $queue.Enqueue($rootPid)
    while ($queue.Count) {
        $id = $queue.Dequeue()
        foreach ($c in $all | Where-Object { $_.ParentProcessId -eq $id -and $_.CreationDate -ge ($tree | Where-Object ProcessId -eq $id).CreationDate }) {
            $tree += $c; $queue.Enqueue($c.ProcessId)
        }
    }
    $tree
}
# Kills the whole tree and waits (up to 30 s) until none of its processes is left.
function Stop-Tree([int]$rootPid) {
    $tree = Get-Tree $rootPid
    taskkill /PID $rootPid /T /F 2>&1 | Out-Null
    foreach ($p in $tree) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    $until = (Get-Date).AddSeconds(30)
    do {
        $left = @($tree | Where-Object { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ProcessId)"; $p -and $p.CreationDate -eq $_.CreationDate })
        if ($left.Count) { Start-Sleep -Milliseconds 500 }
    } while ($left.Count -and (Get-Date) -lt $until)
    $left.Count
}

function Show-Toast([string]$title, [string]$body) {
    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
        $text = $xml.GetElementsByTagName('text')
        $text.Item(0).AppendChild($xml.CreateTextNode($title)) | Out-Null
        $text.Item(1).AppendChild($xml.CreateTextNode($body)) | Out-Null
        $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
    } catch { Add-Content $log "toast failed: $_" }
}

Add-Type -Namespace Win32 -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
[Win32.Power]::SetThreadExecutionState([uint32]'0x80000003') | Out-Null  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED

# Leftovers of a run that froze earlier: node/python processes from this folder (exact folder, not history-channel-copy) older
# than the longest possible run plus 30 min. A fixed age: a run that starts late has a short limit, which must not make younger,
# still legitimate processes look frozen.
# Test-Leftover start
function Test-Leftover($p) {
    $p.Name -in 'node.exe', 'python.exe' -and $p.CommandLine -like "*$root\*" -and $p.CreationDate -lt (Get-Date).AddMinutes(-($maxLimitMinutes + 30))
}
# Test-Leftover end
Get-CimInstance Win32_Process |
    Where-Object { Test-Leftover $_ } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Add-Content $log "stopped leftover process $($_.ProcessId) from $($_.CreationDate)" }

Set-Location $root
$started = Get-Date
$p = Start-Process -FilePath 'node' -ArgumentList "`"$root\tools\daily.mjs`"" -WorkingDirectory $root -NoNewWindow -PassThru `
    -RedirectStandardOutput "$log.out" -RedirectStandardError "$log.err"
$null = $p.Handle  # keeps the exit code readable after the process ends
if ($p.WaitForExit($limitMinutes * 60 * 1000)) {
    $code = $p.ExitCode
} else {
    $left = Stop-Tree $p.Id
    $code = 1
    Add-Content $log "TIMED OUT after $limitMinutes min: stopped (processes still running after 30 s: $left)"
}
Get-Content "$log.out", "$log.err" -ErrorAction SilentlyContinue | Add-Content $log
Remove-Item "$log.out", "$log.err" -ErrorAction SilentlyContinue
[Win32.Power]::SetThreadExecutionState([uint32]'0x80000000') | Out-Null

$summaryFile = Join-Path $root 'last-run.json'
$s = $null
if ((Test-Path $summaryFile) -and (Get-Item $summaryFile).LastWriteTime -ge $started) { $s = Get-Content $summaryFile -Raw | ConvertFrom-Json }
if (-not $s) {
    if ((Get-Content $log -Raw -ErrorAction SilentlyContinue) -match 'another run holds port') { exit 0 }  # an earlier run is still busy
    Show-Toast 'History channel: run did not finish' "Log: $log"
} elseif ($s.errors.Count -gt 0) {
    Show-Toast 'History channel: needs a look' "$($s.errors[0]) ($($s.errors.Count) problem(s)). Log: $log"
} elseif ($s.ready.Count -gt 0) {
    Show-Toast 'History channel: ready for review' "$($s.ready -join '; ')"
} elseif ($s.scheduled.Count -gt 0) {
    Show-Toast 'History channel: scheduled' "$($s.scheduled -join '; ')"
}
exit $code
