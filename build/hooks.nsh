; Passage depuis le launcher Electron. Tauri s'installe au meme endroit et sous le
; meme nom d'exe qu'Electron : l'epingle de la barre des taches et les raccourcis
; du joueur continuent de fonctionner. Tauri pose deja l'AUMID sur ses raccourcis.
; Les donnees (%APPDATA%\launcher et les instances) ne sont jamais touchees.
;
; Tout ce qui touche a la session n'agit que dans le dossier par defaut : une
; installation d'essai (/D=) ne desinstalle et ne modifie rien.

!define DOSSIER_ELECTRON "$LOCALAPPDATA\Programs\launcher"

; La page de choix du dossier doit afficher le vrai dossier.
!define MUI_CUSTOMFUNCTION_GUIINIT DossierParDefaut
Function DossierParDefaut
  ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
    StrCpy $INSTDIR "${DOSSIER_ELECTRON}"
  ${EndIf}
FunctionEnd

Var ancienDemarrage

!macro NSIS_HOOK_PREINSTALL
  ; En silencieux, aucune page : le dossier se corrige ici.
  ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
    StrCpy $INSTDIR "${DOSSIER_ELECTRON}"
    SetOutPath $INSTDIR
    RMDir "$LOCALAPPDATA\${PRODUCTNAME}"
  ${EndIf}

  ${If} $INSTDIR == "${DOSSIER_ELECTRON}"
  ${AndIf} ${FileExists} "$INSTDIR\Uninstall Launcher - Hub du RP.exe"
    ReadRegStr $ancienDemarrage HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "fr.hubdurp.launcher"
    ; --keep-shortcuts garde les raccourcis et l'epingle, --updated garde les donnees.
    ; `_?=` rend l'appel synchrone : sans lui, le desinstallateur rend la main tout de suite.
    SetOutPath $TEMP
    ExecWait '"$INSTDIR\Uninstall Launcher - Hub du RP.exe" /currentuser /S --keep-shortcuts --updated _?=$INSTDIR'
    Delete "$INSTDIR\Uninstall Launcher - Hub du RP.exe"
    SetOutPath $INSTDIR
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $INSTDIR == "${DOSSIER_ELECTRON}"
    ${If} $ancienDemarrage != ""
      WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "fr.hubdurp.launcher" '"$INSTDIR\${MAINBINARYNAME}.exe" --cache'
    ${EndIf}
    ; L'icone des raccourcis d'Electron pointait sur un fichier de ses ressources :
    ; on les reecrit au meme endroit, seulement s'ils existent.
    ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}
    ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}
!macroend
