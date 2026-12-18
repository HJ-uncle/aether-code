; Override electron-builder's close/force-kill path for both setup and uninstall.
; nsProcess returns 603 only when no matching process was found.
!ifndef AETHER_SETUP_PIPE
  !define AETHER_SETUP_PIPE "aether-code-setup-v1"
!endif
!macro customCheckAppRunning
  Push $0
  aetherCheckAgain:
    nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCmp $0 603 aetherReady
    StrCmp $0 0 0 aetherUnknown
    !ifndef BUILD_UNINSTALLER
      ; Pass the path as data, not as PowerShell source. Never force-close an old client.
      System::Call 'kernel32::SetEnvironmentVariableW(w "AETHER_SETUP_TARGET", w "$INSTDIR\${APP_EXECUTABLE_FILENAME}") i.r0'
      StrCmp $0 0 aetherUnknown
      nsExec::Exec /TIMEOUT=18000 `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$ErrorActionPreference='Stop';$$p=[IO.Pipes.NamedPipeClientStream]::new('.','${AETHER_SETUP_PIPE}',[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Anonymous);try{$$p.Connect(800);$$w=[IO.StreamWriter]::new($$p);$$w.WriteLine($$env:AETHER_SETUP_TARGET);$$w.Flush();$$s=[IO.StreamReader]::new($$p).ReadLine();if($$s -eq 'closing'){exit 0};if($$s -eq 'busy'){exit 2};exit 1}finally{$$p.Dispose()}"`
      Pop $0
      StrCmp $0 2 aetherBusy
      StrCmp $0 0 0 aetherUnknown
      Push $1
      StrCpy $1 150
      aetherWaitExit:
        Sleep 200
        nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
        Pop $0
        StrCmp $0 0 0 aetherWaitDone
        IntOp $1 $1 - 1
        IntCmp $1 0 aetherWaitDone aetherWaitDone aetherWaitExit
      aetherWaitDone:
      Pop $1
      StrCmp $0 603 aetherReady aetherUnknown
    !else
      Goto aetherUnknown
    !endif
  aetherBusy:
    IfSilent aetherBlocked
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Aether 还有任务、审批、排队消息或终端。请等待任务完成并关闭终端，然后重试。" IDRETRY aetherCheckAgain
    Goto aetherBlocked
  aetherUnknown:
    IfSilent aetherBlocked
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法确认 Aether 已退出。请保存工作，正常退出所有 Aether 窗口后重试。" IDRETRY aetherCheckAgain
  aetherBlocked:
    Pop $0
    SetErrorLevel 1618
    Quit
  aetherReady:
    Pop $0
!macroend
