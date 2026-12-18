' Starts run.ps1 with no window at all (window style 0) and waits for it, so Task Scheduler tracks the real run.
' Task Scheduler action: wscript.exe "C:\Users\nithi\history-channel\run-hidden.vbs"
Dim dir, shell
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
Set shell = CreateObject("WScript.Shell")
WScript.Quit shell.Run("powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\run.ps1""", 0, True)
