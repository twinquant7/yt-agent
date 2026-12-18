' Starts run.ps1 with no window at all (window style 0) and waits for it, so Task Scheduler tracks the real run.
' Task Scheduler action: wscript.exe "C:\Users\nithi\banyan-tales\run-hidden.vbs" [daily|weekly]
Dim dir, shell, mode
mode = "daily"
If WScript.Arguments.Count > 0 Then mode = WScript.Arguments(0)
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
Set shell = CreateObject("WScript.Shell")
WScript.Quit shell.Run("powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\run.ps1"" -Mode " & mode, 0, True)
