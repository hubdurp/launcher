//! Launcher du Hub du RP, version Tauri 2 (phase 0 : socle).
//!
//! L'interface reste celle d'Electron (`src/renderer/`). Seul le pont change :
//! `api-tauri.js` expose le meme `window.launcher` que `preload.js`, au-dessus
//! des commandes declarees ici.

mod etat;
mod interface;
mod magasin;
mod secret;

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

/// Seule fenetre de l'application. Les commandes n'obeissent qu'a elle.
const PRINCIPALE: &str = "principale";

/// Pont vers l'interface, injecte avant tout script de la page, comme un preload.
static PONT: &str = include_str!("../../src/renderer/api-tauri.js");

/* ------------------------------------------------------------- garde */

/// Equivalent d'`expediteurSur` : la commande vient de la fenetre principale,
/// de son cadre principal, et d'une page servie par notre protocole.
///
/// Les capacites Tauri limitent deja les commandes a cette fenetre et aux
/// origines locales ; ce controle de plus vaut pour le jour ou une seconde
/// fenetre, un cadre ou une page distante apparaitraient par megarde.
fn expediteur_sur(webview: &tauri::Webview) -> Result<(), String> {
    let origine_ok = webview.url().map(|u| u.origin().ascii_serialization() == interface::ORIGINE).unwrap_or(false);
    if webview.label() == PRINCIPALE && webview.window().label() == PRINCIPALE && origine_ok {
        Ok(())
    } else {
        Err("Expéditeur refusé".into())
    }
}

fn ctx(app: &AppHandle) -> etat::Ctx {
    etat::Ctx::lire(&app.package_info().version.to_string())
}

/* ---------------------------------------------------------- commandes */

#[derive(serde::Deserialize, Default)]
struct OptionsEtat {
    #[serde(default)]
    fast: bool,
}

#[tauri::command]
fn app_state(app: AppHandle, webview: tauri::Webview, options: Option<OptionsEtat>) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    let rapide = options.unwrap_or_default().fast;
    // Lecture de fichiers et DPAPI : quelques millisecondes, sans reseau en phase 0.
    Ok(etat::app_state(&ctx(&app), rapide))
}

#[tauri::command]
fn settings_get(app: AppHandle, webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(etat::reglages(&ctx(&app)))
}

#[tauri::command]
fn game_settings(app: AppHandle, webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(etat::reglages_jeu(&ctx(&app)))
}

#[tauri::command]
fn update_get(webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(etat::update_get())
}

#[tauri::command]
fn news_list(app: AppHandle, webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(etat::news_list(&ctx(&app)))
}

/// Joueurs en jeu selon le HUB : sans reseau, la table vide qu'Electron rend sur un echec.
#[tauri::command]
fn instances_playing(webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(json!({}))
}

/// Notes du launcher vues. Electron l'ecrit dans le store ; ici rien n'est
/// ecrit tant que les deux versions partagent ce fichier (les notes
/// reviendront a chaque ouverture de la version Tauri, sans gene pour Electron).
#[tauri::command]
fn whatsnew_seen(webview: tauri::Webview) -> Result<bool, String> {
    expediteur_sur(&webview)?;
    Ok(true)
}

/// Aucune installation ni partie ne peut etre en cours avant la phase 1.
#[tauri::command]
fn game_activity(webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(Value::Null)
}

/// Etat initial de la sonde du HUB, qui arrive avec le reseau.
#[tauri::command]
fn hub_status(webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(json!({ "joignable": true, "incident": null }))
}

#[tauri::command]
fn window_minimize(window: tauri::Window, webview: tauri::Webview) -> Result<(), String> {
    expediteur_sur(&webview)?;
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: tauri::Window, webview: tauri::Webview) -> Result<(), String> {
    expediteur_sur(&webview)?;
    let r = if window.is_fullscreen().unwrap_or(false) {
        window.set_fullscreen(false)
    } else if window.is_maximized().unwrap_or(false) {
        window.unmaximize()
    } else {
        window.maximize()
    };
    r.map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_full_screen(window: tauri::Window, webview: tauri::Webview) -> Result<(), String> {
    expediteur_sur(&webview)?;
    let plein = window.is_fullscreen().unwrap_or(false);
    window.set_fullscreen(!plein).map_err(|e| e.to_string())?;
    // Le plein ecran ne declenche pas toujours de redimensionnement : on previent l'interface.
    envoyer_etat(&window);
    Ok(())
}

/// Pas encore de zone de notification (phase 4) : la croix quitte, comme Electron sans zone.
#[tauri::command]
fn window_close(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    expediteur_sur(&webview)?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn window_show(window: tauri::Window, webview: tauri::Webview, vue: Option<Value>) -> Result<(), String> {
    expediteur_sur(&webview)?;
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    if let Some(v) = vue.filter(|v| !v.is_null()) {
        let _ = window.emit_to(PRINCIPALE, "notif:open", v);
    }
    Ok(())
}

/// Deplacement de la fenetre sans cadre, demande par le pont sur une zone
/// `-webkit-app-region: drag`, que WebView2 n'applique pas de lui-meme.
#[tauri::command]
fn window_drag(window: tauri::Window, webview: tauri::Webview) -> Result<(), String> {
    expediteur_sur(&webview)?;
    window.start_dragging().map_err(|e| e.to_string())
}

/* ------------------------------------------------------------- fenetre */

/// Fenetre sans cadre : c'est l'interface qui dessine le bouton agrandir, elle
/// doit savoir quand l'etat change par un autre chemin (Windows + fleche, F11).
fn envoyer_etat(window: &tauri::Window) {
    let etat = json!({
        "maximized": window.is_maximized().unwrap_or(false),
        "fullScreen": window.is_fullscreen().unwrap_or(false),
    });
    let _ = window.emit_to(PRINCIPALE, "window:state", etat);
}

static ICONE_CLAIRE: &[u8] = include_bytes!("../../build/icons/hubrp-light.ico");
static ICONE_SOMBRE: &[u8] = include_bytes!("../../build/icons/hubrp-dark.ico");

/// Theme de la barre des taches (et non celui des applications) : logo encre
/// sur un Windows clair, blanc sur un Windows sombre, comme `themedIcon()`.
#[cfg(windows)]
fn barre_claire() -> bool {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let w = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let cle = w(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
    let nom = w("SystemUsesLightTheme");
    let mut valeur: u32 = 1;
    let mut taille = std::mem::size_of::<u32>() as u32;
    // SAFETY : chaines terminees par zero, tampon de la taille annoncee.
    let r = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, cle.as_ptr(), nom.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut valeur as *mut u32).cast(), &mut taille)
    };
    // Valeur absente : Windows est clair par defaut.
    r != 0 || valeur == 1
}

#[cfg(not(windows))]
fn barre_claire() -> bool {
    true
}

fn icone() -> Option<Image<'static>> {
    Image::from_bytes(if barre_claire() { ICONE_CLAIRE } else { ICONE_SOMBRE }).ok()
}

fn creer_fenetre(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let adresse = interface::adresse_accueil().parse().expect("adresse de l'interface");
    let mut b = WebviewWindowBuilder::new(app, PRINCIPALE, WebviewUrl::CustomProtocol(adresse))
        .title("Launcher - Hub du RP")
        .inner_size(1180.0, 720.0)
        .min_inner_size(1000.0, 640.0)
        .decorations(false)
        .background_color(tauri::window::Color(0x0f, 0x11, 0x16, 0xff))
        // Montree au premier affichage de la page, comme `ready-to-show`.
        .visible(false)
        .initialization_script(PONT)
        // Glisser un fichier sur la fenetre ne doit pas naviguer vers lui ; le
        // depot de mods (phase 1) passera par l'evenement natif de Tauri.
        .disable_drag_drop_handler()
        // Aucune navigation hors de l'interface ; les liens web partiront dans
        // le navigateur avec `open:external` (phase 1).
        .on_navigation(|u| u.origin().ascii_serialization() == interface::ORIGINE)
        .on_page_load(|w, charge| {
            if charge.event() == PageLoadEvent::Finished {
                let _ = w.show();
            }
        });
    if let Some(i) = icone() {
        b = b.icon(i)?;
    }
    // Developpement seulement : port de debogage pour lire la console et faire
    // des captures, y compris lance par l'explorateur (qui ne transmet pas
    // l'environnement). Les options par defaut de Tauri sont reprises : les
    // remplacer sans elles reactiverait SmartScreen et le lecteur PDF integre.
    #[cfg(debug_assertions)]
    {
        b = b.additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=9335",
        );
    }
    let w = b.build()?;

    let fenetre = w.as_ref().window();
    w.on_window_event(move |ev| match ev {
        WindowEvent::Resized(_) => envoyer_etat(&fenetre),
        // Changement de theme pendant que le launcher est ouvert : l'icone suit.
        WindowEvent::ThemeChanged(_) => {
            if let Some(i) = icone() {
                let _ = fenetre.set_icon(i);
            }
        }
        _ => {}
    });
    Ok(w)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .register_uri_scheme_protocol(interface::SCHEMA, |ctx, requete| interface::repondre(ctx.app_handle(), &requete))
        .invoke_handler(tauri::generate_handler![
            app_state,
            settings_get,
            game_settings,
            update_get,
            news_list,
            instances_playing,
            game_activity,
            hub_status,
            whatsnew_seen,
            window_minimize,
            window_toggle_maximize,
            window_toggle_full_screen,
            window_close,
            window_show,
            window_drag,
        ])
        .setup(|app| {
            creer_fenetre(app.handle())?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("echec au demarrage du launcher");
}
