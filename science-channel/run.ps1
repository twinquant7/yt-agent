# Space channel runner, called by Task Scheduler through run-hidden.vbs (no window), twice a day:
# each run finishes unfinished uploads, then fills every open slot in the next 72 hours (tools/daily.mjs).
# Keeps the PC awake while it works and has a time limit, so a frozen run is stopped and reported instead of blocking the next one.
# The toast reads last-run.json, the summary daily.mjs writes at the end of every run.
$root = $PSScriptRoot
$logDir = Join-Path $root 'runs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir "$(Get-Date -Format 'yyyy-MM-dd_HHmm').log"
$limitMinutes = 180  # daily.mjs stops starting new work after 150 min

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

# Leftovers of a run that froze earlier: node/python processes from this folder older than the time limit plus 30 min.
Get-CimInstance Win32_Process |
    Where-Object { $_.Name -in 'node.exe', 'python.exe' -and $_.CommandLine -like "*$root*" -and $_.CreationDate -lt (Get-Date).AddMinutes(-($limitMinutes + 30)) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Add-Content $log "stopped leftover process $($_.ProcessId) from $($_.CreationDate)" }

Set-Location $root
$started = Get-Date
$p = Start-Process -FilePath 'node' -ArgumentList "`"$root\tools\daily.mjs`"" -WorkingDirectory $root -NoNewWindow -PassThru `
    -RedirectStandardOutput "$log.out" -RedirectStandardError "$log.err"
$null = $p.Handle  # keeps the exit code readable after the process ends
if ($p.WaitForExit($limitMinutes * 60 * 1000)) {
    $code = $p.ExitCode
} else {
    Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $p.Id } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    $code = 1
    Add-Content $log "TIMED OUT after $limitMinutes min: stopped"
}
Get-Content "$log.out", "$log.err" -ErrorAction SilentlyContinue | Add-Content $log
Remove-Item "$log.out", "$log.err" -ErrorAction SilentlyContinue
[Win32.Power]::SetThreadExecutionState([uint32]'0x80000000') | Out-Null

$summaryFile = Join-Path $root 'last-run.json'
$s = $null
if ((Test-Path $summaryFile) -and (Get-Item $summaryFile).LastWriteTime -ge $started) { $s = Get-Content $summaryFile -Raw | ConvertFrom-Json }
if (-not $s) {
    if ((Get-Content $log -Raw -ErrorAction SilentlyContinue) -match 'another run holds port') { exit 0 }  # an earlier run is still busy
    Show-Toast 'Space channel: run did not finish' "Log: $log"
} elseif ($s.errors.Count -gt 0) {
    Show-Toast 'Space channel: needs a look' "$($s.errors[0]) ($($s.errors.Count) problem(s)). Log: $log"
} elseif ($s.ready.Count -gt 0) {
    Show-Toast 'Space channel: ready for review' "$($s.ready -join '; ')"
} elseif ($s.scheduled.Count -gt 0) {
    Show-Toast 'Space channel: scheduled' "$($s.scheduled -join '; ')"
}
exit $code
