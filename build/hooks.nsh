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

; Tutoiement, comme dans le launcher. Les textes d'origine de NSIS vouvoient ; une
; definition deja posee l'emporte sur la leur. Ceux de Tauri sont dans French.nsh.
; Titre court : celui d'origine tient sur trois lignes et la derniere est coupee.
!define MUI_TEXT_WELCOME_INFO_TITLE "Installer $(^NameDA)"
!define MUI_TEXT_WELCOME_INFO_TEXT "Tu vas installer $(^NameDA) sur ton ordinateur.$\r$\n$\r$\nClique sur Suivant pour continuer."
!define MUI_TEXT_DIRECTORY_TITLE "Dossier d'installation"
!define MUI_TEXT_DIRECTORY_SUBTITLE "Choisis le dossier où installer $(^NameDA)."
!define MUI_DIRECTORYPAGE_TEXT_TOP "$(^NameDA) sera installé dans le dossier ci-dessous. Clique sur Parcourir pour en choisir un autre, puis sur Suivant pour installer."
!define MUI_TEXT_INSTALLING_SUBTITLE "$(^NameDA) s'installe."
!define MUI_TEXT_FINISH_INFO_TEXT "$(^NameDA) est installé.$\r$\n$\r$\nClique sur Fermer pour terminer."
!define MUI_TEXT_FINISH_INFO_REBOOT "Redémarre ton ordinateur pour terminer l'installation de $(^NameDA). Redémarrer maintenant ?"
!define MUI_TEXT_STARTMENU_TITLE "Menu Démarrer"
!define MUI_TEXT_STARTMENU_SUBTITLE "Choisis un dossier du menu Démarrer pour les raccourcis."
!define MUI_INNERTEXT_STARTMENU_TOP "Choisis un dossier du menu Démarrer, ou entre un nom pour en créer un."
!define MUI_UNCONFIRMPAGE_TEXT_TOP "$(^NameDA) sera désinstallé de ton ordinateur. Clique sur Désinstaller pour continuer."
!define MUI_UNTEXT_CONFIRM_SUBTITLE "Supprimer $(^NameDA) de ton ordinateur."
!define MUI_UNTEXT_UNINSTALLING_SUBTITLE "$(^NameDA) se désinstalle."
FileErrorText "Le fichier suivant n'a pas pu être écrit :$\r$\n$\r$\n$0$\r$\n$\r$\nClique sur Abandonner pour arrêter, Réessayer pour recommencer ou Ignorer pour passer ce fichier." "Le fichier suivant n'a pas pu être écrit :$\r$\n$\r$\n$0$\r$\n$\r$\nClique sur Réessayer pour recommencer ou Annuler pour arrêter."

; Ce fichier est inclus avant les definitions du gabarit : ${PRODUCTNAME} n'existe
; pas encore hors d'une macro.
!define ANCIEN_NOM "Launcher - Hub du RP"
!define ANCIEN_EXE "$INSTDIR\${ANCIEN_NOM}.exe"
!define ANCIEN_DESINSTALLEUR "$INSTDIR\Uninstall ${ANCIEN_NOM}.exe"
!define DOSSIER_ELECTRON "$LOCALAPPDATA\Programs\launcher"
!define CLE_RUN "fr.hubdurp.launcher"
!define CLE_WEBVIEW2 "Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define EPINGLE "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${ANCIEN_NOM}.lnk"
!define TRACE_PASSAGE "$TEMP\launcher-passage.log"

Var ancienDemarrage
Var ancienCode
Var ancienEssai
Var ancienAttente
Var ancienBureau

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

; La mise a jour doit toujours rendre un launcher ouvert, l'ancien si elle a
; echoue. `/R` vient de Tauri et du pont ; `--force-run` d'electron-updater, pour
; un joueur passe directement d'une 0.1.x a cette version.
Function RouvrirAncien
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/R" $R1
  ${If} ${Errors}
    ClearErrors
    ${GetOptions} $R0 "--force-run" $R1
  ${EndIf}
  ${IfNot} ${Errors}
  ${AndIf} ${FileExists} "${ANCIEN_EXE}"
    nsis_tauri_utils::RunAsUser "${ANCIEN_EXE}" ""
  ${EndIf}
FunctionEnd

Function .onInstFailed
  Call RouvrirAncien
FunctionEnd

; Tout ce qui peut manquer au nouveau launcher se verifie avant de retirer l'ancien.
!macro ABANDONNER MOTIF TEXTE
  !insertmacro TRACE "abandon : ${MOTIF}"
  SetErrorLevel 2
  MessageBox MB_OK|MB_ICONEXCLAMATION "${TEXTE}" /SD IDOK
  Call RouvrirAncien
  Quit
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; En silencieux, aucune page : le dossier se corrige ici.
  ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
    StrCpy $INSTDIR "${DOSSIER_ELECTRON}"
    SetOutPath $INSTDIR
    RMDir "$LOCALAPPDATA\${PRODUCTNAME}"
  ${EndIf}

  ; Pris avant de retirer l'ancien exe : tant qu'il manque, ouvrir un raccourci fait
  ; proposer par Windows de le supprimer.
  StrCpy $ancienBureau 0
  ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
    StrCpy $ancienBureau 1
  ${EndIf}

  ${If} $INSTDIR == "${DOSSIER_ELECTRON}"
  ${AndIf} ${FileExists} "${ANCIEN_DESINSTALLEUR}"
    ; Sans WebView2, la fenetre du nouveau launcher ne s'ouvrirait pas.
    ; Installe pour tout le PC, il s'inscrit dans la vue 32 bits du registre, que
    ; l'installateur (vue 64 bits) ne voit que par WOW6432Node.
    ReadRegStr $R0 HKLM "SOFTWARE\WOW6432Node\${CLE_WEBVIEW2}" "pv"
    ${If} $R0 == ""
    ${OrIf} $R0 == "0.0.0.0"
      ReadRegStr $R0 HKLM "SOFTWARE\${CLE_WEBVIEW2}" "pv"
    ${EndIf}
    ${If} $R0 == ""
    ${OrIf} $R0 == "0.0.0.0"
      ReadRegStr $R0 HKCU "SOFTWARE\${CLE_WEBVIEW2}" "pv"
    ${EndIf}
    ${If} $R0 == ""
    ${OrIf} $R0 == "0.0.0.0"
      !insertmacro ABANDONNER "WebView2 absent" "Microsoft Edge WebView2 n'a pas pu être installé. Vérifie ta connexion, puis relance l'installation."
    ${EndIf}
    ; Le nouvel exe est ecrit une premiere fois a cote : disque plein ou antivirus
    ; se voient ici, pendant que l'ancien launcher est encore entier.
    InitPluginsDir
    ClearErrors
    File "/oname=$PLUGINSDIR\nouveau.exe" "${MAINBINARYSRCPATH}"
    ${If} ${Errors}
    ${OrIfNot} ${FileExists} "$PLUGINSDIR\nouveau.exe"
      !insertmacro ABANDONNER "nouvel exe non ecrit" "Le launcher n'a pas pu être écrit sur le disque. Libère de l'espace ou vérifie ton antivirus, puis relance l'installation."
    ${EndIf}
    ; Les raccourcis sont poses plus bas : le gabarit remettrait celui du bureau que le joueur a retire.
    StrCpy $NoShortcutMode 1

    ReadRegStr $ancienDemarrage HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${CLE_RUN}"
    !insertmacro ATTENDRE_FERMETURE 40
    !insertmacro TRACE "attente de fermeture : $ancienAttente demi-secondes"

    ; Comme electron-builder : une copie hors du dossier. Lance sur place, le
    ; desinstallateur ne peut pas deplacer son propre fichier et abandonne tout.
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
      !insertmacro ABANDONNER "ancien launcher garde" "L'ancienne version n'a pas pu être retirée. Ferme le launcher, puis relance l'installation."
    ${EndIf}
  ${EndIf}
!macroend

; L'icone des raccourcis d'Electron pointait sur un fichier de ses ressources :
; on les reecrit au meme endroit.
!macro POSER_RACCOURCI CHEMIN
  CreateShortcut "${CHEMIN}" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "${CHEMIN}"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Dernier filet : en silencieux, NSIS passe sous silence un fichier non ecrit.
  ${IfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
  ${AndIf} ${FileExists} "$PLUGINSDIR\nouveau.exe"
    CopyFiles /SILENT "$PLUGINSDIR\nouveau.exe" "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro TRACE "exe pose depuis la copie"
  ${EndIf}
  ${If} $INSTDIR == "${DOSSIER_ELECTRON}"
    !insertmacro TRACE "nouveau launcher ecrit"
    ${If} $ancienDemarrage != ""
      WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${CLE_RUN}" '"$INSTDIR\${MAINBINARYNAME}.exe" --cache'
    ${EndIf}
    ; Menu Demarrer : toujours, sans lui le joueur ne trouve plus le launcher.
    !insertmacro POSER_RACCOURCI "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${If} $ancienBureau = 1
    ${OrIf} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      !insertmacro POSER_RACCOURCI "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
    ; Une epingle retiree ne se remet pas par programme : Windows tient sa liste a part.
    ${If} ${FileExists} "${EPINGLE}"
      !insertmacro POSER_RACCOURCI "${EPINGLE}"
    ${EndIf}
    ; Le gabarit ne connait que `/R`, et relance deja si on le lui demande ainsi.
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "/R" $R1
    ${If} ${Errors}
      ClearErrors
      ${GetOptions} $R0 "--force-run" $R1
      ${IfNot} ${Errors}
        nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
      ${EndIf}
    ${EndIf}
    ClearErrors
  ${EndIf}
!macroend

; Le gabarit ne retire que sa propre entree : la notre resterait au demarrage de Windows.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} $INSTDIR == "${DOSSIER_ELECTRON}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${CLE_RUN}"
  ${EndIf}
!macroend
