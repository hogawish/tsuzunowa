; Up to 0.0.3 a second program opened servers. The app does that itself now, and
; the installer does not know the other one, which may still be running.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\tsuzunowa-server.exe" "${PRODUCTNAME}"
  Delete "$INSTDIR\tsuzunowa-server.exe"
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
