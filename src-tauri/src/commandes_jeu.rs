//! Commandes de la phase 2 : journaux, diagnostic, statut Discord, etat d'un
//! serveur, arret du jeu. Portees des `ipcMain.handle` de main.js.

use crate::commandes::ctx;
use crate::etat::Ctx;
use crate::magasin::{self, nombre_ou, vrai};
use crate::paths::{layout, root_dir};
use crate::redact::redact;
use crate::{diagnostic, expediteur_sur, journal, logs, net, ping};
use serde_json::{json, Value};
use tauri::{AppHandle, Webview};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

type R<T> = Result<T, String>;

/// Un journal se designe par sa cle, jamais par un chemin : l'interface ne peut
/// pas faire lire un fichier de son choix.
async fn journal_de(c: &Ctx, id: &str, key: &str) -> R<Value> {
    c.connue(id).map_err(|_| "Instance inconnue".to_string())?;
    logs::list(&layout(id)).into_iter().find(|l| l["key"] == key).ok_or_else(|| "Ce journal n’existe pas encore".to_string())
}

#[tauri::command]
pub async fn logs_list(app: AppHandle, webview: Webview, id: String) -> R<Value> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id).map_err(|_| "Instance inconnue".to_string())?;
    let liste = logs::list(&layout(&id)).into_iter().map(|l| json!({ "key": l["key"], "label": l["label"], "mtime": l["mtime"], "size": l["size"] })).collect::<Vec<_>>();
    Ok(Value::Array(liste))
}

#[tauri::command]
pub async fn logs_read(app: AppHandle, webview: Webview, id: String, key: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let j = journal_de(&ctx(&app), &id, &key).await?;
    logs::read(std::path::Path::new(j["file"].as_str().unwrap_or(""))).await
}

/// Le partage passe par le compte du HUB : sans lui, personne a qui rattacher le journal.
fn acces(c: &Ctx) -> R<logs::Acces> {
    match c.hub_token().filter(|_| !c.mode_local()) {
        Some(token) => Ok(logs::Acces { hub_url: c.cfg["auth"]["hubUrl"].as_str().unwrap_or("").to_string(), token }),
        None => Err("Connectez-vous au HUB pour partager un journal".into()),
    }
}

#[tauri::command]
pub async fn logs_share(app: AppHandle, webview: Webview, id: String, key: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let j = journal_de(&c, &id, &key).await?;
    let (url, lien) = logs::share(std::path::Path::new(j["file"].as_str().unwrap_or("")), &acces(&c)?, &key, &id, &c.version).await?;
    journal::write("info", &format!("journal « {} » de {id} partage : {url}", j["label"].as_str().unwrap_or("")));
    let _ = app.clipboard().write_text(url.clone());
    // Seule une page du HUB part vers le navigateur : `share` l'a deja verifie.
    let _ = app.opener().open_url(url.clone(), None::<&str>);
    Ok(json!({ "url": url, "id": lien }))
}

#[tauri::command]
pub async fn logs_unshare(app: AppHandle, webview: Webview, lien: String) -> R<bool> {
    expediteur_sur(&webview)?;
    logs::unshare(&lien, &acces(&ctx(&app))?).await?;
    journal::write("info", &format!("journal partage {lien} retire"));
    Ok(true)
}

#[tauri::command]
pub async fn logs_reveal(app: AppHandle, webview: Webview, id: String, key: String) -> R<()> {
    expediteur_sur(&webview)?;
    let j = journal_de(&ctx(&app), &id, &key).await?;
    let _ = app.opener().reveal_item_in_dir(j["file"].as_str().unwrap_or(""));
    Ok(())
}

#[tauri::command]
pub fn open_logs(app: AppHandle, webview: Webview) -> R<String> {
    expediteur_sur(&webview)?;
    let dir = root_dir().join("logs");
    std::fs::create_dir_all(&dir).map_err(|e| net::texte_io(&e))?;
    Ok(match app.opener().open_path(dir.to_string_lossy(), None::<&str>) {
        Ok(()) => String::new(),
        Err(e) => e.to_string(),
    })
}

/* ------------------------------------------------------------ diagnostic */

fn item(label: &str, status: &str, detail: String) -> Value {
    json!({ "section": "Comptes", "label": label, "status": status, "detail": detail })
}

#[tauri::command]
pub async fn diagnostic_run(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let fin = journal::temps("diagnostic");
    let mut comptes = vec![];
    if !c.mode_local() {
        comptes.push(match c.store.get("hubProfile").filter(|p| vrai(Some(p))) {
            Some(p) => item("Profil du HUB", "ok", p["username"].as_str().unwrap_or("").to_string()),
            None => item("Profil du HUB", "ko", "aucun : reconnectez-vous avec Discord".into()),
        });
    }
    let msa = c.comptes().into_iter().find(|a| a["type"] == "msa");
    if msa.is_none() && !c.mode_local() {
        comptes.push(item("Compte Minecraft", "ko", "aucun : ajoutez votre compte Microsoft".into()));
    }
    if let Some(m) = &msa {
        // Le jeton Minecraft vit 24 h et se renouvelle seul ; une echeance tres
        // depassee veut dire que le renouvellement echoue depuis longtemps.
        let tard = m["expiresAt"].as_f64().filter(|e| *e != 0.0).is_some_and(|e| crate::mojang::now_ms() as f64 - e > 30.0 * 24.0 * 3600.0 * 1000.0);
        let nom = m["username"].as_str().unwrap_or("").to_string();
        comptes.push(item("Compte Microsoft", if tard { "warn" } else { "ok" }, if tard { format!("{nom}, à reconnecter") } else { nom }));
    }
    let exe = if cfg!(windows) { "java.exe" } else { "java" };
    let racine = root_dir();
    let ctxd = diagnostic::Contexte {
        hub_url: c.cfg["auth"]["hubUrl"].as_str().unwrap_or("").to_string(),
        auth_url: c.cfg["auth"]["baseUrl"].as_str().unwrap_or("").to_string(),
        hub_token: c.hub_token(),
        data_dir: racine.clone(),
        ram_gb: nombre_ou(c.store.get("ram").unwrap_or(&c.cfg["ram"]).get("max"), 6.0),
        java_bin: racine.join("java").join("java-runtime-epsilon").join("bin").join(exe),
        comptes,
    };
    let items = diagnostic::run(&ctxd).await;
    fin(&format!("{} echec(s)", items.iter().filter(|i| i["status"] == "ko").count()));

    let signe = |s: &Value| match s.as_str() {
        Some("ok") => "OK ",
        Some("warn") => "!! ",
        _ => "XX ",
    };
    let mut lignes = vec![
        format!("Diagnostic du launcher du HUB, {}", journal::date_locale()),
        format!("Launcher {} · {} · {} Go", c.version, crate::rules::os_description(), crate::etat::ram_totale_go().round()),
        String::new(),
    ];
    lignes.extend(items.iter().map(|i| format!("{}[{}] {} : {}", signe(&i["status"]), i["section"].as_str().unwrap_or(""), i["label"].as_str().unwrap_or(""), i["detail"].as_str().unwrap_or(""))));
    lignes.extend([String::new(), "--- fin du journal ---".to_string(), journal::tail(40)]);
    let report = redact(&lignes.join("\n"));
    journal::write("diagnostic", &items.iter().map(|i| format!("{} {}", i["status"].as_str().unwrap_or(""), i["label"].as_str().unwrap_or(""))).collect::<Vec<_>>().join(", "));
    Ok(json!({ "items": items, "report": report }))
}

#[tauri::command]
pub fn diagnostic_copy(app: AppHandle, webview: Webview, text: Option<String>) -> R<bool> {
    expediteur_sur(&webview)?;
    let _ = app.clipboard().write_text(redact(&text.unwrap_or_default()));
    Ok(true)
}

/* ------------------------------------------------------ Discord, serveur */

#[tauri::command]
pub fn settings_discord(webview: Webview, enabled: Option<bool>) -> R<bool> {
    expediteur_sur(&webview)?;
    let actif = enabled == Some(true);
    magasin::set("discordPresence", Value::Bool(actif)).map_err(|e| net::texte_io(&e))?;
    journal::write("discord", &format!("statut {}", if actif { "active" } else { "desactive" }));
    crate::partie::remontrer_presence();
    Ok(Ctx::lire(env!("CARGO_PKG_VERSION")).store.get("discordPresence") != Some(&Value::Bool(false)))
}

/// Etat du serveur par Server List Ping.
#[tauri::command]
pub async fn instance_status(app: AppHandle, webview: Webview, id: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let Some(i) = ctx(&app).instance(&id) else { return Ok(Value::Null) };
    let Some(host) = i["server"]["host"].as_str().filter(|h| !h.is_empty()).map(String::from) else { return Ok(Value::Null) };
    let port = i["server"]["port"].as_u64().filter(|p| *p != 0).unwrap_or(25565) as u16;
    Ok(ping::ping(&host, port).await.unwrap_or(Value::Null))
}
