// Liste des commandes de l'application declaree a Tauri : sans elle, toute
// commande serait ouverte a toute fenetre. Avec elle, chacune doit etre permise
// explicitement dans capabilities/principale.json, comme l'etaient les canaux
// enveloppes par `expediteurSur` cote Electron.
const COMMANDES: &[&str] = &[
    "app_state",
    "settings_get",
    "game_settings",
    "update_get",
    "update_check",
    "update_install",
    "news_list",
    "instances_playing",
    "game_activity",
    "hub_status",
    "instance_select",
    "instance_status",
    "logs_list",
    "logs_read",
    "logs_share",
    "logs_unshare",
    "logs_reveal",
    "open_logs",
    "diagnostic_run",
    "diagnostic_copy",
    "settings_discord",
    "game_stop",
    "auth_hub",
    "auth_cancel_pairing",
    "auth_microsoft",
    "auth_cancel_microsoft",
    "accounts_select",
    "accounts_remove",
    "auth_logout",
    "auth_login",
    "auth_register",
    "instance_size",
    "instance_disk",
    "instance_uninstall",
    "game_play",
    "install_pause",
    "install_cancel",
    "settings_set",
    "game_settings_set",
    "settings_ram",
    "game_reset_video",
    "options_sources",
    "options_import",
    "mods_view_cmd",
    "mods_optional",
    "mods_add",
    "mods_toggle",
    "mods_remove",
    "mods_folder",
    "mods_updates",
    "mods_update",
    "packs_view_cmd",
    "packs_add",
    "depot_image",
    "packs_remove",
    "packs_folder",
    "packs_sources",
    "packs_source_list",
    "packs_import",
    "open_game_dir",
    "open_data_dir",
    "open_external",
    "whatsnew_seen",
    "window_minimize",
    "window_toggle_maximize",
    "window_toggle_full_screen",
    "window_close",
    "window_show",
    "window_drag",
    "system_hardware",
    "data_choose",
    "data_move",
    "friends_snapshot",
    "friends_search",
    "friends_suggestions",
    "friends_request",
    "friends_respond",
    "friends_cancel",
    "friends_remove",
    "friends_presence",
    "friends_chat_poll",
    "friends_chat_open",
    "friends_chat_history",
    "friends_chat_send",
    "friends_group_create",
    "friends_group_rename",
    "friends_group_invite",
    "friends_group_leave",
    "chat_poll",
    "chat_history",
    "chat_post",
    "chat_images",
    "chat_edit",
    "chat_delete",
    "chat_react",
    "chat_typing",
    "chat_forward",
    "chat_player",
    "chat_link",
    "chat_my_game",
    "chat_screenshots",
    "chat_group_respond",
    "chat_group_look",
    "chat_group_logo",
    "chat_profile_image",
    "chat_choose_profile_image",
];

/// La capacite est ecrite d'apres la meme liste : une commande ajoutee ici est
/// permise a la fenetre principale, et a elle seule, sans liste a tenir a la main.
fn capacite() {
    let mut permissions: Vec<String> = COMMANDES.iter().map(|c| format!("allow-{}", c.replace('_', "-"))).collect();
    permissions.push("core:event:allow-listen".into());
    permissions.push("core:event:allow-unlisten".into());
    let json = format!(
        "{{\n  \"$schema\": \"../gen/schemas/desktop-schema.json\",\n  \"identifier\": \"principale\",\n  \"description\": \"Fenetre principale, interface servie par le protocole hub: uniquement. Fichier ecrit par build.rs.\",\n  \"windows\": [\"principale\"],\n  \"webviews\": [\"principale\"],\n  \"permissions\": [\n{}\n  ]\n}}\n",
        permissions.iter().map(|p| format!("    \"{p}\"")).collect::<Vec<_>>().join(",\n")
    );
    let chemin = std::path::Path::new("capabilities/principale.json");
    // Reecrit seulement s'il change : sinon cargo reconstruirait a chaque fois.
    if std::fs::read_to_string(chemin).ok().as_deref() != Some(json.as_str()) {
        std::fs::write(chemin, json).expect("capacite");
    }
}

fn main() {
    // Le numero montre au joueur vient de package.json, celui du code de Cargo.toml.
    println!("cargo:rerun-if-changed=../package.json");
    let paquet = std::fs::read_to_string("../package.json").expect("package.json");
    assert!(paquet.contains(&format!("\"version\": \"{}\"", env!("CARGO_PKG_VERSION"))), "Cargo.toml et package.json portent deux versions");
    capacite();
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDES)),
    )
    .expect("echec de tauri-build");
}
