; Polymux is usually still in the tray when a new version goes in. Tauri's installer closes the app, but the server
; it started takes a moment longer to save the sessions, and Windows can't replace node.exe until it has stopped.
!macro WAIT_FOR_SERVER
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  ${If} ${FileExists} "$INSTDIR\payload\polymux\node.exe"
    StrCpy $R9 0
    ${Do}
      ClearErrors
      FileOpen $R8 "$INSTDIR\payload\polymux\node.exe" a ; fails while it runs
      ${IfNot} ${Errors}
        FileClose $R8
        ${ExitDo}
      ${EndIf}
      Sleep 500
      IntOp $R9 $R9 + 1
    ${LoopUntil} $R9 >= 30
  ${EndIf}
!macroend
!macro NSIS_HOOK_PREINSTALL
  !insertmacro WAIT_FOR_SERVER
!macroend
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro WAIT_FOR_SERVER
!macroend
