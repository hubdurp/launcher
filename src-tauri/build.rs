// Liste des commandes de l'application declaree a Tauri : sans elle, toute
// commande serait ouverte a toute fenetre. Avec elle, chacune doit etre permise
// explicitement dans capabilities/principale.json, comme l'etaient les canaux
// enveloppes par `expediteurSur` cote Electron.
const COMMANDES: &[&str] = &[
    "app_state",
    "settings_get",
    "game_settings",
    "update_get",
    "news_list",
    "instances_playing",
    "game_activity",
    "hub_status",
    "whatsnew_seen",
    "window_minimize",
    "window_toggle_maximize",
    "window_toggle_full_screen",
    "window_close",
    "window_show",
    "window_drag",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDES)),
    )
    .expect("echec de tauri-build");
}
