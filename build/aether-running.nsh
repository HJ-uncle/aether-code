; Override electron-builder's close/force-kill path for both setup and uninstall.
; nsProcess returns 603 only when no matching process was found.
!macro customCheckAppRunning
  Push $0
  aetherCheckAgain:
    nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCmp $0 603 aetherReady
    IfSilent aetherBlocked
    StrCmp $0 0 0 aetherUnknown
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Aether 仍在运行。请等待任务和命令完成，保存工作并正常退出 Aether，然后重试。" IDRETRY aetherCheckAgain
    Goto aetherBlocked
  aetherUnknown:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法确认 Aether 已退出（$0）。为保护正在执行的任务，本次操作已暂停。" IDRETRY aetherCheckAgain
  aetherBlocked:
    Pop $0
    SetErrorLevel 1618
    Quit
  aetherReady:
    Pop $0
!macroend
