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

; Icone des raccourcis selon le theme de la barre des taches : logo blanc sur un
; Windows sombre, encre sur un Windows clair. Windows ne change pas seul l'icone
; d'un programme, on la choisit donc a chaque installation et mise a jour.
; Le raccourci epingle a la barre des taches est mis a jour aussi s'il existe.
!macro customInstall
  ReadRegDWORD $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" "SystemUsesLightTheme"
  StrCpy $1 "$INSTDIR\resources\icons\hubrp-light.ico"
  ${if} $0 == 0
    StrCpy $1 "$INSTDIR\resources\icons\hubrp-dark.ico"
  ${endIf}
  ${if} ${FileExists} "$1"
    ${if} ${FileExists} "$newStartMenuLink"
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$1" 0 "" "" "${APP_DESCRIPTION}"
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${endIf}
    ${if} ${FileExists} "$newDesktopLink"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$1" 0 "" "" "${APP_DESCRIPTION}"
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    ${endIf}
    StrCpy $2 "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"
    ${if} ${FileExists} "$2"
      CreateShortCut "$2" "$appExe" "" "$1" 0 "" "" "${APP_DESCRIPTION}"
      WinShell::SetLnkAUMI "$2" "${APP_ID}"
    ${endIf}
  ${endIf}
!macroend
