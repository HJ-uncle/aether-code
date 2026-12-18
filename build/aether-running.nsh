; Simple running-app check for both setup and uninstall.
; nsProcess returns 603 when no matching process is found.
!macro customCheckAppRunning
  Push $0
  Push $1
  aetherCheckAgain:
    nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCmp $0 603 aetherReady
    IfSilent aetherClose
    !ifndef BUILD_UNINSTALLER
      MessageBox MB_YESNO|MB_ICONEXCLAMATION "检测到 Aether 正在运行，是否关闭并继续安装？" IDYES aetherClose
    !else
      MessageBox MB_YESNO|MB_ICONEXCLAMATION "检测到 Aether 正在运行，是否关闭并继续卸载？" IDYES aetherClose
    !endif
    Goto aetherCancelled
  aetherClose:
    nsProcess::_CloseProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCpy $1 25
    aetherWaitClose:
      Sleep 200
      nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
      Pop $0
      StrCmp $0 603 aetherReady
      IntOp $1 $1 - 1
      IntCmp $1 0 aetherForceKill aetherForceKill aetherWaitClose
  aetherForceKill:
    nsProcess::_KillProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCpy $1 25
    aetherWaitKill:
      Sleep 200
      nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
      Pop $0
      StrCmp $0 603 aetherReady
      IntOp $1 $1 - 1
      IntCmp $1 0 aetherKillFailed aetherKillFailed aetherWaitKill
  aetherKillFailed:
    IfSilent aetherCancelled
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法关闭 Aether，请手动退出后重试。" IDRETRY aetherCheckAgain
  aetherCancelled:
    Pop $1
    Pop $0
    SetErrorLevel 1618
    Quit
  aetherReady:
    Pop $1
    Pop $0
!macroend
