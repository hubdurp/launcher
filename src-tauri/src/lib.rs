//! Launcher du Hub du RP, version Tauri 2 (phase 0 : socle).
//!
//! L'interface reste celle d'Electron (`src/renderer/`). Seul le pont change :
//! `api-tauri.js` expose le meme `window.launcher` que `preload.js`, au-dessus
//! des commandes declarees ici.

mod auth;
mod commandes;
mod comptes;
mod commandes_jeu;
mod etat;
mod fabric;
mod guide;
mod hub;
mod install;
mod interface;
mod magasin;
mod modrinth;
mod mods;
mod mojang;
mod net;
mod options;
mod pack;
mod packs;
mod pair;
mod paths;
mod progress;
mod rules;
mod diagnostic;
mod discord;
mod journal;
mod launch;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod mac;
mod logs;
mod partie;
mod ping;
mod maj;
mod redact;
mod secret;
mod social;
mod systeme;
#[cfg(unix)]
mod unix;
mod zone;
mod state;

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::webview::{PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

/// Seule fenetre de l'application. Les commandes n'obeissent qu'a elle.
pub(crate) const PRINCIPALE: &str = "principale";

/// Pont vers l'interface, injecte avant tout script de la page, comme un preload.
static PONT: &str = include_str!("../../src/renderer/api-tauri.js");

/* ------------------------------------------------------------- garde */

/// Equivalent d'`expediteurSur` : la commande vient de la fenetre principale,
/// de son cadre principal, et d'une page servie par notre protocole.
///
/// Les capacites Tauri limitent deja les commandes a cette fenetre et aux
/// origines locales ; ce controle de plus vaut pour le jour ou une seconde
/// fenetre, un cadre ou une page distante apparaitraient par megarde.
pub(crate) fn expediteur_sur(webview: &tauri::Webview) -> Result<(), String> {
    let origine_ok = webview.url().map(|u| interface::est_interface(&u)).unwrap_or(false);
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
async fn update_check(app: AppHandle, webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(maj::verifier_demande(&app).await)
}

#[tauri::command]
fn update_install(app: AppHandle, webview: tauri::Webview) -> Result<bool, String> {
    expediteur_sur(&webview)?;
    maj::installer(&app)
}

#[tauri::command]
fn update_get(webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(etat::update_get())
}

/// Notes du launcher vues.
#[tauri::command]
fn whatsnew_seen(app: AppHandle, webview: tauri::Webview) -> Result<bool, String> {
    expediteur_sur(&webview)?;
    magasin::set("versionVue", Value::from(app.package_info().version.to_string())).map_err(|e| net::texte_io(&e))?;
    Ok(true)
}

/// Etat initial de la sonde du HUB, qui arrive avec le reseau.
#[tauri::command]
fn hub_status(webview: tauri::Webview) -> Result<Value, String> {
    expediteur_sur(&webview)?;
    Ok(zone::etat_hub())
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

/// Zone de notification active : la croix range le launcher, Quitter est dans le menu de l'icone.
#[tauri::command]
fn window_close(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    expediteur_sur(&webview)?;
    if zone::croix_range(&app) {
        journal::write("info", "fermeture demandee par l'interface (croix) : rangee dans la zone");
        return Ok(());
    }
    journal::write("info", "fermeture demandee par l'interface (croix)");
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

#[cfg(not(target_os = "linux"))]
static ICONE_CLAIRE: &[u8] = include_bytes!("../../build/icons/hubrp-light.ico");
#[cfg(not(target_os = "linux"))]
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

#[cfg(target_os = "macos")]
fn barre_claire() -> bool {
    true
}

pub(crate) fn icone() -> Option<Image<'static>> {
    // Une AppImage ne sait pas si le panneau est clair ou sombre : la tuile se voit sur les deux.
    #[cfg(target_os = "linux")]
    return Image::from_bytes(include_bytes!("../../build/icon-linux.png")).ok();
    #[cfg(not(target_os = "linux"))]
    Image::from_bytes(if barre_claire() { ICONE_CLAIRE } else { ICONE_SOMBRE }).ok()
}

/// Preferences que l'interface garde dans la page (theme, favoris, tri, alertes).
/// Electron les rangeait sous une autre origine : la version pont les a copiees
/// dans `interface.json`, posees ici une seule fois, avant tout script de la page.
fn reprise_interface() -> String {
    let lu = std::fs::read(magasin::fichier_store().with_file_name("interface.json")).ok().filter(|b| b.len() < 2_000_000);
    let cles: serde_json::Map<String, Value> = lu
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter(|(k, v)| k.starts_with("hub") && v.is_string())
        .collect();
    if cles.is_empty() {
        return String::new();
    }
    format!(
        "(() => {{ try {{ if (location.origin !== {:?} || window.top !== window || localStorage.getItem('hub.repris')) return; const p = {}; for (const k of Object.keys(p)) if (localStorage.getItem(k) === null) localStorage.setItem(k, p[k]); localStorage.setItem('hub.repris', '1'); }} catch {{ /* stockage indisponible */ }} }})();",
        interface::ORIGINE,
        Value::Object(cles)
    )
}

fn creer_fenetre(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let adresse = interface::adresse_accueil().parse().expect("adresse de l'interface");
    let mut b = WebviewWindowBuilder::new(app, PRINCIPALE, WebviewUrl::CustomProtocol(adresse))
        .title("Launcher - Hub du RP")
        .inner_size(1180.0, 720.0)
        .min_inner_size(1000.0, 640.0)
        .center()
        // Ni rechargement, ni impression, ni recherche d'Edge : F11 et Ctrl+K sont a l'interface.
        .browser_accelerator_keys(false)
        // Comme `brancherPermissions` : les notifications, et rien d'autre (camera, micro, position...).
        .on_permission_request(|_, demande| match demande {
            PermissionKind::Notifications => PermissionResponse::Allow,
            _ => PermissionResponse::Deny,
        })
        .background_color(tauri::window::Color(0x0f, 0x11, 0x16, 0xff))
        // Montree au premier affichage de la page, comme `ready-to-show`.
        .visible(false)
        .initialization_script(reprise_interface())
        .initialization_script(PONT)
        // Aucune navigation hors de l'interface ; les liens web partiront dans
        // le navigateur avec `open:external` (phase 1).
        .on_navigation(interface::est_interface)
        .on_page_load(|w, charge| {
            // Demarre avec Windows : reste dans la zone de notification, sans fenetre.
            if charge.event() == PageLoadEvent::Finished && !zone::demarre_cache(w.app_handle()) {
                let _ = w.show();
            }
        });
    // macOS garde ses trois pastilles, posees sur la barre de l'interface ; ailleurs,
    // l'interface dessine ses boutons.
    #[cfg(target_os = "macos")]
    {
        b = b.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true).traffic_light_position(tauri::LogicalPosition::new(16.0, 24.0));
    }
    #[cfg(not(target_os = "macos"))]
    {
        b = b.decorations(false);
    }
    if let Some(i) = icone() {
        b = b.icon(i)?;
    }
    // Essai isole : son propre profil, pour ne pas ecrire dans celui du launcher installe.
    if std::env::var_os("LAUNCHER_STORE").is_some() {
        b = b.data_directory(magasin::fichier_store().with_file_name("webview"));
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
        // La pastille rouge ne passe pas par `window_close` : meme rangement dans la zone.
        #[cfg(target_os = "macos")]
        WindowEvent::CloseRequested { api, .. } if zone::croix_range(fenetre.app_handle()) => api.prevent_close(),
        // Chaque fermeture laisse une trace : un launcher qui se ferme seul se retrouve ici.
        WindowEvent::CloseRequested { .. } => journal::write("info", "fermeture de la fenetre demandee"),
        WindowEvent::Destroyed => journal::write("info", "fenetre detruite"),
        // Glisser-deposer : seuls les chemins vus ici seront acceptes par
        // mods:add et packs:add (equivalent de `cheminsDeposes`). La page recoit
        // de quoi rejouer dragenter, dragover et drop sur l'element vise.
        WindowEvent::DragDrop(d) => {
            use tauri::DragDropEvent as D;
            let (etat, chemins, pos) = match d {
                D::Enter { paths, position } => ("enter", paths.clone(), Some(*position)),
                D::Over { position } => ("over", vec![], Some(*position)),
                D::Drop { paths, position } => {
                    commandes::noter_deposes(paths);
                    ("drop", paths.clone(), Some(*position))
                }
                D::Leave => ("leave", vec![], None),
                _ => return,
            };
            let _ = fenetre.emit_to(
                PRINCIPALE,
                "fichiers:glisses",
                json!({ "etat": etat, "chemins": chemins, "x": pos.map(|p| p.x), "y": pos.map(|p| p.y) }),
            );
        }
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
    #[cfg(target_os = "linux")]
    linux::preparer();
    // Une seule instance : avec la zone de notification, relancer le launcher doit
    // ramener la fenetre cachee, pas en ouvrir une seconde. Pas en developpement ni
    // pendant un essai isole, qui doivent pouvoir tourner a cote du launcher installe.
    let mut constructeur = tauri::Builder::default();
    if !cfg!(debug_assertions) && std::env::var_os("LAUNCHER_STORE").is_none() {
        constructeur = constructeur.plugin(tauri_plugin_single_instance::init(|app, _, _| zone::montrer(app, None)));
    }
    #[cfg(target_os = "macos")]
    {
        constructeur = constructeur.menu(mac::menu);
    }
    constructeur
        .on_menu_event(|app, ev| zone::menu(app, ev.id().as_ref()))
        .register_uri_scheme_protocol(interface::SCHEMA, |ctx, requete| interface::repondre(ctx.app_handle(), &requete))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            commandes::app_state,
            commandes::news_list,
            commandes::instances_playing,
            commandes::instance_select,
            commandes_jeu::instance_status,
            commandes_jeu::logs_list,
            commandes_jeu::logs_read,
            commandes_jeu::logs_share,
            commandes_jeu::logs_unshare,
            commandes_jeu::logs_reveal,
            commandes_jeu::open_logs,
            commandes_jeu::diagnostic_run,
            commandes_jeu::diagnostic_copy,
            commandes_jeu::settings_discord,
            commandes::game_stop,
            comptes::auth_hub,
            comptes::auth_cancel_pairing,
            comptes::auth_microsoft,
            comptes::auth_cancel_microsoft,
            comptes::accounts_select,
            comptes::accounts_remove,
            comptes::auth_logout,
            comptes::auth_login,
            comptes::auth_register,
            commandes::instance_size,
            commandes::instance_disk,
            commandes::instance_uninstall,
            commandes::game_play,
            commandes::game_activity,
            commandes::install_pause,
            commandes::install_cancel,
            commandes::settings_set,
            commandes::game_settings_set,
            commandes::settings_ram,
            commandes::game_reset_video,
            commandes::options_sources,
            commandes::options_import,
            commandes::mods_view_cmd,
            commandes::mods_optional,
            commandes::mods_add,
            commandes::mods_toggle,
            commandes::mods_remove,
            commandes::mods_folder,
            commandes::mods_updates,
            commandes::mods_update,
            commandes::packs_view_cmd,
            commandes::packs_add,
            commandes::depot_image,
            commandes::packs_remove,
            commandes::packs_folder,
            commandes::packs_sources,
            commandes::packs_source_list,
            commandes::packs_import,
            social::friends_snapshot,
            social::friends_search,
            social::friends_suggestions,
            social::friends_request,
            social::friends_respond,
            social::friends_cancel,
            social::friends_remove,
            social::friends_presence,
            social::friends_chat_poll,
            social::friends_chat_open,
            social::friends_chat_history,
            social::friends_chat_send,
            social::friends_group_create,
            social::friends_group_rename,
            social::friends_group_invite,
            social::friends_group_leave,
            social::chat_poll,
            social::chat_history,
            social::chat_post,
            social::chat_images,
            social::chat_edit,
            social::chat_delete,
            social::chat_react,
            social::chat_typing,
            social::chat_forward,
            social::chat_player,
            social::chat_link,
            social::chat_my_game,
            social::chat_screenshots,
            social::chat_group_respond,
            social::chat_group_look,
            social::chat_group_logo,
            social::chat_profile_image,
            social::chat_choose_profile_image,
            systeme::system_hardware,
            systeme::data_choose,
            systeme::data_move,
            commandes::open_game_dir,
            commandes::open_data_dir,
            commandes::open_external,
            settings_get,
            game_settings,
            update_get,
            update_check,
            update_install,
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
            // Limite de vitesse choisie par le joueur, valable des le premier telechargement.
            journal::open(&paths::root_dir().join("logs"));
            journal::write("info", &format!("launcher {} (tauri), {}, {} Go", app.package_info().version, rules::os_description(), etat::ram_totale_go().round()));
            let r = etat::reglages(&ctx(app.handle()));
            net::set_speed_limit(magasin::nombre_ou(r.get("speedLimit"), 0.0) * 1024.0 * 1024.0);
            zone::identifiant_application();
            // Interface a chaud : le dernier bundle verifie, attendu au plus quelques secondes (4 s de delai reseau).
            tauri::async_runtime::block_on(maj::assurer_ui(&paths::root_dir(), &magasin::pack()));
            creer_fenetre(app.handle())?;
            zone::maj_zone(app.handle());
            zone::maj_demarrage(app.handle());
            #[cfg(target_os = "linux")]
            linux::poser_menu();
            social::battement(app.handle());
            zone::lancer_sonde(app.handle());
            maj::planifier(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("echec au demarrage du launcher")
        .run(|app, evenement| match evenement {
            // Clic sur l'icone du Dock, fenetre rangee.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { has_visible_windows: false, .. } => zone::montrer(app, None),
            tauri::RunEvent::ExitRequested { code, .. } => journal::write("info", &format!("sortie demandee, code {code:?}")),
            tauri::RunEvent::Exit => {
                journal::write("info", "sortie");
                maj::a_la_sortie(app);
            }
            _ => {}
        });
}
