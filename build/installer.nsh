; Habillage de l'installateur : couleurs du HUB et textes en francais.
; Inclus par electron-builder avant les pages, d'ou les !define ici.

; Fond anthracite et texte blanc sur les pages d'accueil, de fin et l'en-tete,
; pour prolonger la barre laterale au lieu d'un blanc Windows.
!define MUI_BGCOLOR "263635"
!define MUI_TEXTCOLOR "FFFFFF"

!define MUI_FINISHPAGE_TITLE "C'est installé !"
!define MUI_FINISHPAGE_TEXT "Le launcher du Hub du RP est prêt. Connectez-vous avec Discord pour retrouver vos serveurs.$\r$\n$\r$\nLes prochaines versions s'installeront toutes seules."
!define MUI_FINISHPAGE_RUN_TEXT "Ouvrir le launcher"

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "Bienvenue sur le launcher du HUB"
  !define MUI_WELCOMEPAGE_TEXT "Tous les serveurs roleplay du HUB au même endroit : une connexion Discord, et le launcher installe puis tient à jour chaque serveur pour vous.$\r$\n$\r$\nL'installation prend quelques secondes et ne demande aucun droit administrateur."
  !insertmacro MUI_PAGE_WELCOME
!macroend

; Installation pour le seul utilisateur courant, sans poser la question : le
; launcher et ses mises a jour vivent dans le profil, pas dans Program Files.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; Etat des raccourcis avant toute desinstallation : entre le retrait de l'ancien exe
; et l'ecriture du nouveau, plusieurs secondes, Windows ou le joueur peuvent en retirer.
!macro customInit
  Var /GLOBAL bureauAvant
  StrCpy $bureauAvant "0"
  ${if} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    StrCpy $bureauAvant "1"
  ${endIf}
!macroend

!macro poserRaccourci CHEMIN
  CreateShortCut "${CHEMIN}" "$appExe" "" "$1" 0 "" "" "${APP_DESCRIPTION}"
  ClearErrors
  WinShell::SetLnkAUMI "${CHEMIN}" "${APP_ID}"
!macroend

; Icone des raccourcis selon le theme de la barre des taches : logo blanc sur un
; Windows sombre, encre sur un Windows clair. Windows ne change pas seul l'icone
; d'un programme, on la choisit donc a chaque installation et mise a jour.
; Celui du menu Demarrer est toujours repose : electron-builder ne recree jamais un
; raccourci manquant pendant une mise a jour, et le joueur ne trouve plus le launcher.
; Celui du bureau ne revient que s'il etait la ; l'epingle est mise a jour si elle existe.
!macro customInstall
  ReadRegDWORD $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" "SystemUsesLightTheme"
  StrCpy $1 "$INSTDIR\resources\icons\hubrp-light.ico"
  ${if} $0 == 0
    StrCpy $1 "$INSTDIR\resources\icons\hubrp-dark.ico"
  ${endIf}
  ${ifNot} ${FileExists} "$1"
    StrCpy $1 "$appExe"
  ${endIf}
  !insertmacro poserRaccourci "$newStartMenuLink"
  ${if} $bureauAvant == "1"
  ${orIf} ${FileExists} "$newDesktopLink"
    !insertmacro poserRaccourci "$newDesktopLink"
  ${endIf}
  StrCpy $2 "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"
  ${if} ${FileExists} "$2"
    !insertmacro poserRaccourci "$2"
  ${endIf}

  ; La 0.2.0 demande la reouverture par /R, qu'electron-builder ne connait pas.
  ${if} ${Silent}
  ${andIfNot} ${isForceRun}
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "/R" $R1
    ${ifNot} ${Errors}
      ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" ""
    ${endIf}
    ClearErrors
  ${endIf}
!macroend
