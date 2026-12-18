; Compile-only payload: no installer actions. Exercise the real builder hook in silent mode.
Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "Aether guard check"
OutFile "${PROBE}"
!addplugindir "${PLUGINS}"
!addincludedir "${TEMPLATES}\include"
!include "${GUARD}"
!ifmacrondef customCheckAppRunning
  !error "Missing non-destructive guard"
!endif
!include "${TEMPLATES}\include\allowOnlyOneInstallerInstance.nsh"
Section
  StrCpy $INSTDIR "$EXEDIR"
  !insertmacro CHECK_APP_RUNNING
  SetErrorLevel 0
SectionEnd
