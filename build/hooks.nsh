; Passage depuis le launcher Electron : l'ancienne version est desinstallee en
; silence avant l'installation, et le demarrage avec Windows suit si le joueur
; l'avait choisi. Les donnees (%APPDATA%\launcher et le dossier des instances)
; ne sont jamais touchees : l'ancien desinstallateur ne les supprime pas.

Var ancienDemarrage

!macro NSIS_HOOK_PREINSTALL
  ; Ancienne valeur de la cle Run, a retablir apres : le desinstallateur peut la retirer.
  ReadRegStr $ancienDemarrage HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "fr.hubdurp.launcher"
  ; Cle de desinstallation d'Electron (identifiant fr.hubdurp.launcher), dossier par defaut.
  ReadRegStr $R8 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\cbe4ba05-65d2-5367-a8f5-b4c01c69b51f" "QuietUninstallString"
  ${If} $R8 != ""
  ${AndIf} ${FileExists} "$LOCALAPPDATA\Programs\launcher\Uninstall Launcher - Hub du RP.exe"
    ; `_?=` rend l'appel synchrone : sans lui, le desinstallateur se recopie et rend la main tout de suite.
    ExecWait '"$LOCALAPPDATA\Programs\launcher\Uninstall Launcher - Hub du RP.exe" /currentuser /S _?=$LOCALAPPDATA\Programs\launcher'
    Delete "$LOCALAPPDATA\Programs\launcher\Uninstall Launcher - Hub du RP.exe"
    RMDir "$LOCALAPPDATA\Programs\launcher"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $ancienDemarrage != ""
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "fr.hubdurp.launcher" '"$INSTDIR\${MAINBINARYNAME}.exe" --cache'
  ${EndIf}
!macroend
