; The installer closes the app before it replaces or removes it. It does not
; know that there is a second program, which cannot be replaced while it runs.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\tsuzunowa-server.exe" "${PRODUCTNAME}"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\tsuzunowa-server.exe" "${PRODUCTNAME}"
!macroend
