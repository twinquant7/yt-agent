# Banyan Tales runner, called by Task Scheduler through run-hidden.vbs (no window).
#   daily:  12:00 and 15:30 -> make the next one-minute story Short and schedule it for 17:00 (the second run only works if the first failed)
#   weekly: Sunday 09:15    -> join the last 7 stories into one long video, scheduled for Sunday 10:00
# Keeps the PC awake while it works and has a time limit, so a frozen run is stopped and reported instead of blocking the next one.
param([ValidateSet('daily', 'weekly')][string]$Mode = 'daily')
$root = $PSScriptRoot
$logDir = Join-Path $root 'daily\runs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir "$(Get-Date -Format 'yyyy-MM-dd_HHmm')-$Mode.log"
$limitMinutes = 75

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

# Leftovers of a run that froze earlier: node processes from this folder older than 2 hours.
Get-CimInstance Win32_Process |
    Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like "*$root*" -and $_.CreationDate -lt (Get-Date).AddHours(-2) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Add-Content $log "stopped leftover process $($_.ProcessId) from $($_.CreationDate)" }

Set-Location $root
$p = Start-Process -FilePath 'node' -ArgumentList "`"$root\tools\$Mode.mjs`"" -WorkingDirectory $root -NoNewWindow -PassThru `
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

if ($Mode -eq 'weekly') {
    if ($code -ne 0) { Show-Toast 'Banyan Tales: weekly collection failed' "Log: $log" }
    elseif ((Get-Content $log -Raw) -match 'scheduled: (\S+)') { Show-Toast 'Banyan Tales: weekly collection scheduled' "$($Matches[1]) - live Sunday 10:00" }
    exit $code
}
$entry = (Get-Content (Join-Path $root 'daily\log.json') -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json) | Select-Object -Last 1
if ($entry -and $entry.status -eq 'scheduled' -and $code -eq 0 -and (Get-Content $log -Raw) -match 'scheduled: ') {
    Show-Toast 'Banyan Tales: story scheduled' "$($entry.title) - live $(([datetime]$entry.publishAt).ToLocalTime().ToString('ddd dd MMM HH:mm'))"
} elseif ($code -ne 0) {
    Show-Toast 'Banyan Tales: no story this run' "$($entry.error) Log: $log"
}
exit $code
