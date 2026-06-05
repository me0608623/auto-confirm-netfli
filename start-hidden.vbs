' 可攜版：隱藏視窗啟動 start-bot.bat（自動定位本檔所在資料夾，不寫死路徑）。
' 雙擊即可在背景無視窗執行；setup.ps1 會在「啟動」資料夾建立指向本檔的捷徑。
Dim fso, here, sh
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = here
sh.Run """" & here & "\start-bot.bat""", 0, False
