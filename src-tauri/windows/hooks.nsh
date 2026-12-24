!macro PandacodeSetAside exe
  System::Call 'kernel32::GetTickCount()i.R1'
  Rename "${exe}" "${exe}.preso-$R1"
!macroend

!ifndef PANDACODE_INSTANCE_MUTEX
  !define PANDACODE_INSTANCE_MUTEX "ai.pandacode.desktop-sim"
!endif

!define MUI_CUSTOMFUNCTION_GUIINIT PandacodeFreeHeldExe

Function PandacodeFreeHeldExe
  Push $0
  Push $1
  Push $2
  Push $3
  Push $R0
  Push $R1
  ${If} ${FileExists} "$INSTDIR\pandacode.exe"
    ClearErrors
    FileOpen $R0 "$INSTDIR\pandacode.exe" a
    ${IfNot} ${Errors}
      FileClose $R0
    ${Else}
      System::Call 'kernel32::OpenMutex(i 0x100000, i 0, t "${PANDACODE_INSTANCE_MUTEX}") p .r0'
      ${If} $0 P= 0
        !insertmacro PandacodeSetAside "$INSTDIR\pandacode.exe"
        CopyFiles /SILENT "$INSTDIR\pandacode.exe.preso-$R1" "$INSTDIR\pandacode.exe"
      ${Else}
        System::Call 'kernel32::CloseHandle(p r0)'
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ClearErrors
  Pop $R1
  Pop $R0
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  !ifmacrodef CheckIfAppIsRunning
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !endif
  Delete "$INSTDIR\${MAINBINARYNAME}.exe.preso-*"
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    FileOpen $R0 "$INSTDIR\${MAINBINARYNAME}.exe" a
    ${If} ${Errors}
      !insertmacro PandacodeSetAside "$INSTDIR\${MAINBINARYNAME}.exe"
    ${Else}
      FileClose $R0
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend
