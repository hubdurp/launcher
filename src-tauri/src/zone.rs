//! Zone de notification, demarrage avec Windows, alertes du bureau et sonde du
//! HUB : portage de `majZone`, `majDemarrage`, `notify` et `sonderHub` de
//! `src/main/main.js`.

use crate::commandes::ctx;
use crate::{etat, net, PRINCIPALE};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, UserAttentionType};

/// Vrai quand « Quitter » a ete choisi : la croix ne range alors plus la fenetre.
static QUITTER: AtomicBool = AtomicBool::new(false);
static ZONE: Mutex<Option<TrayIcon>> = Mutex::new(None);

fn zone_voulue(app: &AppHandle) -> bool {
    // GNOME n'a pas de zone de notification : y ranger la fenetre la ferait disparaitre.
    #[cfg(target_os = "linux")]
    if !crate::linux::zone_presente() {
        return false;
    }
    etat::reglages(&ctx(app)).get("zone") == Some(&Value::Bool(true))
}

/// Lance par Windows au demarrage de session : reste dans la zone, sans fenetre.
pub fn demarre_cache(app: &AppHandle) -> bool {
    std::env::args().any(|a| a == "--cache") && zone_voulue(app)
}

/// Ramene la fenetre devant ; `vue` est transmise a l'interface (`notif:open`).
pub fn montrer(app: &AppHandle, vue: Option<Value>) {
    let Some(w) = app.get_webview_window(PRINCIPALE) else { return };
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    if let Some(v) = vue.filter(|v| !v.is_null()) {
        let _ = w.emit_to(PRINCIPALE, "notif:open", v);
    }
}

pub fn quitter(app: &AppHandle) {
    QUITTER.store(true, Ordering::SeqCst);
    app.exit(0);
}

/// La croix range le launcher quand la zone est active ; Quitter est dans le menu de l'icone.
pub fn croix_range(app: &AppHandle) -> bool {
    if !zone_voulue(app) || QUITTER.load(Ordering::SeqCst) || ZONE.lock().unwrap().is_none() {
        return false;
    }
    if let Some(w) = app.get_webview_window(PRINCIPALE) {
        let _ = w.hide();
    }
    true
}

/// Cree ou retire l'icone selon le reglage.
pub fn maj_zone(app: &AppHandle) {
    let mut g = ZONE.lock().unwrap();
    if !zone_voulue(app) {
        // Retirer l'icone la fait disparaitre : on lache la poignee.
        // Tauri en garde une copie : sans ce retrait, l'icone resterait affichee.
        *g = None;
        let _ = app.remove_tray_by_id("zone");
        return;
    }
    if g.is_some() {
        return;
    }
    match creer_icone(app) {
        Ok(t) => *g = Some(t),
        Err(e) => crate::journal::write("erreur", &format!("zone de notification : {e}")),
    }
}

/// Menu de l'icone. Pose une seule fois au demarrage : attache a l'icone, il
/// s'ajouterait a chaque fois que le joueur la reactive.
pub fn menu(app: &AppHandle, id: &str) {
    match id {
        "ouvrir" => montrer(app, None),
        "amis" => montrer(app, Some(json!({ "vue": "amis" }))),
        "majs" => {
            crate::maj::verifier_en_fond(app);
            montrer(app, Some(json!({ "vue": "majs" })));
        }
        "quitter" => quitter(app),
        _ => {}
    }
}

fn creer_icone(app: &AppHandle) -> tauri::Result<TrayIcon> {
    let ouvrir = MenuItem::with_id(app, "ouvrir", "Ouvrir", true, None::<&str>)?;
    let amis = MenuItem::with_id(app, "amis", "Amis", true, None::<&str>)?;
    let majs = MenuItem::with_id(app, "majs", "Vérifier les mises à jour", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quitter", "Quitter", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&ouvrir, &amis, &majs, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut b = TrayIconBuilder::with_id("zone")
        .tooltip("Launcher du HUB")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|t, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                montrer(t.app_handle(), None);
            }
        });
    if let Some(i) = crate::icone() {
        // La barre de menus de macOS colore elle-meme les silhouettes, selon son fond.
        b = b.icon_templated(i);
    }
    b.build(app)
}

/* ------------------------------------------------ demarrage avec Windows */

/// Valeur de la cle Run : le meme nom que sous Electron, pour qu'une session
/// ne lance jamais les deux launchers.
#[cfg(windows)]
const NOM_RUN: &str = "fr.hubdurp.launcher";

/// Seulement dans un build distribue : un lancement de developpement ne doit pas toucher aux sessions du joueur.
#[cfg(windows)]
pub fn maj_demarrage(app: &AppHandle) {
    use windows_sys::Win32::System::Registry::*;
    // Essais : un magasin ou un dossier de donnees redirige ne doit jamais toucher a la session du joueur.
    if cfg!(debug_assertions) || std::env::var_os("LAUNCHER_STORE").is_some() || std::env::var_os("LAUNCHER_DATA_DIR").is_some() {
        return;
    }
    let veut = etat::reglages(&ctx(app)).get("demarrage") == Some(&Value::Bool(true));
    let large = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let chemin = large(r"Software\Microsoft\Windows\CurrentVersion\Run");
    let nom = large(NOM_RUN);
    unsafe {
        let mut cle: HKEY = std::ptr::null_mut();
        if RegCreateKeyExW(HKEY_CURRENT_USER, chemin.as_ptr(), 0, std::ptr::null(), 0, KEY_SET_VALUE, std::ptr::null(), &mut cle, std::ptr::null_mut()) != 0 {
            return;
        }
        if veut {
            if let Ok(exe) = std::env::current_exe() {
                let v = large(&format!("\"{}\" --cache", exe.display()));
                RegSetValueExW(cle, nom.as_ptr(), 0, REG_SZ, v.as_ptr().cast(), (v.len() * 2) as u32);
            }
        } else {
            RegDeleteValueW(cle, nom.as_ptr());
        }
        RegCloseKey(cle);
    }
}

#[cfg(target_os = "linux")]
pub fn maj_demarrage(app: &AppHandle) {
    crate::linux::demarrage(etat::reglages(&ctx(app)).get("demarrage") == Some(&Value::Bool(true)));
}

#[cfg(target_os = "macos")]
pub fn maj_demarrage(app: &AppHandle) {
    crate::mac::demarrage(etat::reglages(&ctx(app)).get("demarrage") == Some(&Value::Bool(true)));
}

/* ---------------------------------------------------------- notification */

/// Alerte Windows, seulement si le joueur regarde ailleurs : une longue
/// installation se laisse tourner en fond, autant dire quand elle est finie.
/// L'interface la dessine (API Notification de la page) : un clic ramene le
/// launcher devant, sur la vue `vue`.
pub fn notifier(app: &AppHandle, titre: &str, corps: &str, vue: Option<Value>) {
    let Some(w) = app.get_webview_window(PRINCIPALE) else { return };
    if w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false) {
        return;
    }
    let _ = w.request_user_attention(Some(UserAttentionType::Informational));
    let _ = w.emit_to(PRINCIPALE, "notif:native", json!({ "title": titre, "body": corps, "vue": vue }));
}

/* ----------------------------------------------------------- sonde du HUB */

static ETAT_HUB: Mutex<Option<Value>> = Mutex::new(None);

pub fn etat_hub() -> Value {
    ETAT_HUB.lock().unwrap().clone().unwrap_or_else(|| json!({ "joignable": true, "incident": null }))
}

async fn sonder(app: &AppHandle) {
    let c = ctx(app);
    if c.mode_local() {
        return;
    }
    let url = format!("{}/api/launcher/status", c.cfg["auth"]["hubUrl"].as_str().unwrap_or(""));
    let precedent = etat_hub();
    let res = net::client().get(url).header("Cache-Control", "no-store").timeout(Duration::from_secs(8)).send().await;
    let suivant = match res {
        Ok(r) if r.status().is_success() => match r.json::<Value>().await {
            Ok(j) => {
                let i = j.get("incident").filter(|i| i["titre"].is_string());
                let incident = i.map(|i| {
                    let niveau = i["niveau"].as_str().filter(|n| ["info", "alerte", "panne"].contains(n)).unwrap_or("info");
                    let coupe = |s: &str, n: usize| String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>());
                    json!({
                        "niveau": niveau,
                        "titre": coupe(i["titre"].as_str().unwrap_or(""), 80),
                        "texte": i["texte"].as_str().filter(|t| !t.is_empty()).map(|t| coupe(t, 240)),
                    })
                });
                json!({ "joignable": true, "incident": incident })
            }
            Err(_) => json!({ "joignable": false, "incident": precedent["incident"] }),
        },
        _ => json!({ "joignable": false, "incident": precedent["incident"] }),
    };
    if suivant != precedent {
        *ETAT_HUB.lock().unwrap() = Some(suivant.clone());
        let _ = app.emit_to(PRINCIPALE, "hub:status", suivant);
    }
}

/// Une sonde au demarrage, puis toutes les 90 secondes.
pub fn lancer_sonde(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut tic = tokio::time::interval(Duration::from_secs(90));
        // Au reveil du PC, une seule fois et non un rattrapage de toute la veille.
        tic.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tic.tick().await;
            sonder(&app).await;
        }
    });
}

/// Identifiant d'application de la fenetre : le meme que les raccourcis crees par
/// l'installateur, pour que Windows regroupe la fenetre avec le raccourci epingle.
/// Un lancement de developpement prend un autre identifiant : sinon Windows
/// rattache le raccourci epingle a l'exe de developpement, nom et icone compris.
#[cfg(windows)]
pub fn identifiant_application() {
    let id = if cfg!(debug_assertions) { "fr.hubdurp.launcher.dev" } else { "fr.hubdurp.launcher" };
    let large: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(large.as_ptr());
    }
}

#[cfg(not(windows))]
pub fn identifiant_application() {}
