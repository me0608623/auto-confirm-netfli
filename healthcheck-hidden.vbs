' 無視窗執行 healthcheck.ps1（避免排程任務每 10 分鐘閃一個 PowerShell 視窗）。
' setup.ps1 註冊的排程任務指向本檔；也可雙擊手動跑一次健康檢查。
Dim fso, here, sh
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = here
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & here & "\healthcheck.ps1""", 0, False
