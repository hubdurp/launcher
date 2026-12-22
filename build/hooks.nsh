; Passage depuis le launcher Electron. Tauri s'installe au meme endroit et sous le
; meme nom d'exe qu'Electron : l'epingle de la barre des taches et les raccourcis
; du joueur continuent de fonctionner. Tauri pose deja l'AUMID sur ses raccourcis.
; Les donnees (%APPDATA%\launcher et les instances) ne sont jamais touchees.
;
; Regle : tant que l'ancien launcher n'est pas entierement retire, rien de lui
; n'est supprime. En cas d'echec il reste complet et se rouvre.
;
; Tout ce qui touche a la session n'agit que dans le dossier par defaut : une
; installation d'essai (/D=) ne desinstalle et ne modifie rien.

!include LogicLib.nsh

; Ce fichier est inclus avant les definitions du gabarit : ${PRODUCTNAME} n'existe
; pas encore hors d'une macro.
!define ANCIEN_NOM "Launcher - Hub du RP"
!define ANCIEN_EXE "$INSTDIR\${ANCIEN_NOM}.exe"
!define ANCIEN_DESINSTALLEUR "$INSTDIR\Uninstall ${ANCIEN_NOM}.exe"
!define DOSSIER_ELECTRON "$LOCALAPPDATA\Programs\launcher"
!define CLE_RUN "fr.hubdurp.launcher"
!define TRACE_PASSAGE "$TEMP\launcher-passage.log"

Var ancienDemarrage
Var ancienCode
Var ancienEssai
Var ancienAttente

!macro TRACE TEXTE
  FileOpen $R9 "${TRACE_PASSAGE}" a
  FileSeek $R9 0 END
  FileWrite $R9 "${TEXTE}$\r$\n"
  FileClose $R9
!macroend

; Un exe en cours d'execution ne s'ouvre pas en ecriture : on attend que tous
; les processus de l'ancien launcher soient vraiment partis. Sans cela le
; controle « application ouverte » du gabarit abandonne l'installation sans un mot.
!macro ATTENDRE_FERMETURE SECONDES
  StrCpy $ancienAttente 0
  ${Do}
    ${If} ${FileExists} "${ANCIEN_EXE}"
      ClearErrors
      FileOpen $R8 "${ANCIEN_EXE}" a
      ${IfNot} ${Errors}
        FileClose $R8
        ${ExitDo}
      ${EndIf}
    ${Else}
      ${ExitDo}
    ${EndIf}
    Sleep 500
    IntOp $ancienAttente $ancienAttente + 1
  ${LoopUntil} $ancienAttente >= ${SECONDES}
!macroend

; La page de choix du dossier doit afficher le vrai dossier.
!define MUI_CUSTOMFUNCTION_GUIINIT DossierParDefaut
Function DossierParDefaut
  ${If} $INSTDIR == "$LOCALAPPDATA\${ANCIEN_NOM}"
    StrCpy $INSTDIR "${DOSSIER_ELECTRON}"
  ${EndIf}
FunctionEnd

; `/R` : la mise a jour doit toujours rendre un launcher ouvert, l'ancien si le
; passage a echoue.
Function RouvrirAncien
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/R" $R1
  ${IfNot} ${Errors}
  ${AndIf} ${FileExists} "${ANCIEN_EXE}"
    nsis_tauri_utils::RunAsUser "${ANCIEN_EXE}" ""
  ${EndIf}
FunctionEnd

Function .onInstFailed
  ${If} ${FileExists} "${ANCIEN_DESINSTALLEUR}"
    Call RouvrirAncien
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  ; En silencieux, aucune page : le dossier se corrige ici.
  ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
    StrCpy $INSTDIR "${DOSSIER_ELECTRON}"
    SetOutPath $INSTDIR
    RMDir "$LOCALAPPDATA\${PRODUCTNAME}"
  ${EndIf}

  ${If} $INSTDIR == "${DOSSIER_ELECTRON}"
  ${AndIf} ${FileExists} "${ANCIEN_DESINSTALLEUR}"
    ReadRegStr $ancienDemarrage HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${CLE_RUN}"
    !insertmacro ATTENDRE_FERMETURE 40
    !insertmacro TRACE "attente de fermeture : $ancienAttente demi-secondes"

    ; Comme electron-builder : une copie hors du dossier. Lance sur place, le
    ; desinstallateur ne peut pas deplacer son propre fichier et abandonne tout.
    InitPluginsDir
    CopyFiles /SILENT "${ANCIEN_DESINSTALLEUR}" "$PLUGINSDIR\ancien-desinstalleur.exe"
    SetOutPath $TEMP
    StrCpy $ancienEssai 0
    ${Do}
      IntOp $ancienEssai $ancienEssai + 1
      StrCpy $ancienCode "non lance"
      ; --keep-shortcuts garde les raccourcis et l'epingle, --updated garde les donnees.
      ; `_?=` rend l'appel synchrone : sans lui, le desinstallateur rend la main tout de suite.
      ExecWait '"$PLUGINSDIR\ancien-desinstalleur.exe" /S /KEEP_APP_DATA /currentuser --keep-shortcuts --updated _?=$INSTDIR' $ancienCode
      !insertmacro TRACE "desinstallation, essai $ancienEssai : $ancienCode"
      ${If} $ancienCode == 0
        ${ExitDo}
      ${EndIf}
      Sleep 1000
    ${LoopUntil} $ancienEssai >= 5
    SetOutPath $INSTDIR

    ${If} $ancienCode != 0
      !insertmacro TRACE "abandon : ancien launcher garde"
      SetErrorLevel 2
      MessageBox MB_OK|MB_ICONEXCLAMATION "L'ancienne version n'a pas pu être retirée. Fermez le launcher puis relancez l'installation." /SD IDOK
      Call RouvrirAncien
      Quit
    ${EndIf}
  ${EndIf}
!macroend

; L'icone des raccourcis d'Electron pointait sur un fichier de ses ressources :
; on les reecrit au meme endroit, seulement s'ils existent.
!macro REECRIRE_RACCOURCI CHEMIN
  ${If} ${FileExists} "${CHEMIN}"
    CreateShortcut "${CHEMIN}" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro SetLnkAppUserModelId "${CHEMIN}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $INSTDIR == "${DOSSIER_ELECTRON}"
    !insertmacro TRACE "nouveau launcher ecrit"
    ${If} $ancienDemarrage != ""
      WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${CLE_RUN}" '"$INSTDIR\${MAINBINARYNAME}.exe" --cache'
    ${EndIf}
    !insertmacro REECRIRE_RACCOURCI "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    !insertmacro REECRIRE_RACCOURCI "$DESKTOP\${PRODUCTNAME}.lnk"
    !insertmacro REECRIRE_RACCOURCI "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${PRODUCTNAME}.lnk"
  ${EndIf}
!macroend
