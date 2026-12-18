; Test-only, no uninstaller, registry operations, plugins, shortcuts or elevation.
Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "Aether isolated file fixture"
OutFile "fixture-${VERSION}.exe"
Section
  IfFileExists "$EXEDIR\lab-only" allowed
  SetErrorLevel 11
  Quit
allowed:
  SetOutPath "$EXEDIR\payload"
  SetOverwrite on
  File /oname=version.txt "${VERSION}.txt"
  IfErrors 0 +2
  SetErrorLevel 10
SectionEnd
