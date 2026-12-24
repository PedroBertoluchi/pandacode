!macro NSIS_HOOK_PREINSTALL
  !ifmacrodef CheckIfAppIsRunning
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !endif
  Delete "$INSTDIR\${MAINBINARYNAME}.exe.preso-*"
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    FileOpen $R0 "$INSTDIR\${MAINBINARYNAME}.exe" a
    ${If} ${Errors}
      System::Call 'kernel32::GetTickCount()i.R1'
      Rename "$INSTDIR\${MAINBINARYNAME}.exe" "$INSTDIR\${MAINBINARYNAME}.exe.preso-$R1"
    ${Else}
      FileClose $R0
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend
