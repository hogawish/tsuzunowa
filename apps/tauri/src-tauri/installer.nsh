; The installer closes the app before it replaces or removes it. It does not
; know that there is a second program, which cannot be replaced while it runs.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\tsuzunowa-server.exe" "${PRODUCTNAME}"
!macroend

; A page can ask for the first screen of the app with a tsuzunowa: link. The
; address stays out of the command, so that a page can say nothing else.
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\tsuzunowa" "" "URL:Tsuzunowa"
  WriteRegStr HKCU "Software\Classes\tsuzunowa" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\tsuzunowa\shell\open\command" "" '"$INSTDIR\tsuzunowa.exe" --start'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\tsuzunowa"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\tsuzunowa-server.exe" "${PRODUCTNAME}"
!macroend
