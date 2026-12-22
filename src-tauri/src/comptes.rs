//! Comptes : connexion au HUB (appairage), comptes Microsoft, bascule et retrait.
//! Porte des `ipcMain.handle('auth:*' / 'accounts:*')` et de `ready()` de main.js.
//!
//! Ce que Tauri ecrit lui-meme (jetons compris) va dans `config-tauri.json`,
//! chiffre par DPAPI ; le store d'Electron n'est jamais modifie.

use crate::auth::{self, CompteMs};
use crate::commandes::{ctx, sync_instances};
use crate::etat::Ctx;
use crate::launch::Compte;
use crate::{expediteur_sur, hub, journal, magasin, net, pair, secret, PRINCIPALE};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Webview};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Notify;

type R<T> = Result<T, String>;

static APPAIRAGE: Mutex<Option<Arc<Notify>>> = Mutex::new(None);
static MICROSOFT: Mutex<Option<Arc<Notify>>> = Mutex::new(None);

/// Seuls les liens web partent vers le navigateur.
fn ouvrir_lien(app: &AppHandle, url: &str) {
    let l = url.to_lowercase();
    if l.starts_with("https://") || l.starts_with("http://") {
        let _ = app.opener().open_url(url, None::<&str>);
    } else {
        journal::write("info", &format!("lien refuse : {}", url.chars().take(60).collect::<String>()));
    }
}

/// `clientToken()` : identifie cette installation, tire une fois puis conserve.
fn client_token(c: &Ctx) -> String {
    if let Some(t) = c.store.str("clientToken").filter(|t| !t.is_empty()) {
        return t.to_string();
    }
    let t: String = (0..16).map(|_| format!("{:02x}", rand::random::<u8>())).collect();
    let _ = magasin::set("clientToken", Value::from(t.clone()));
    t
}

/* ----------------------------------------------------- stockage des comptes */

fn enregistrer(a: &CompteMs) -> R<()> {
    let compte = json!({
        "uuid": a.uuid,
        "username": a.username,
        "type": "msa",
        "secret": secret::chiffrer(&a.access_token),
        "refresh": secret::chiffrer(&a.refresh),
        "xuid": a.xuid,
        "expiresAt": magasin::num(a.expires_at),
        "addedAt": crate::mojang::now_ms(),
    });
    // Lecture et ecriture sous le meme verrou : un retrait de compte pendant un
    // renouvellement ne doit ni ressusciter ce compte ni perdre le jeton neuf.
    magasin::modifier(|m| {
        let mut liste = liste_comptes(m);
        liste.retain(|x| x["uuid"] != a.uuid.as_str());
        liste.push(compte);
        m.insert("accounts".into(), Value::Array(liste));
        m.insert("activeAccount".into(), Value::from(a.uuid.clone()));
    })
    .map_err(|e| net::texte_io(&e))
}

fn liste_comptes(m: &serde_json::Map<String, Value>) -> Vec<Value> {
    m.get("accounts").and_then(Value::as_array).cloned().unwrap_or_default()
}

/// Renouvellement silencieux a l'ouverture : un jeton vivant ne redemande rien au
/// joueur, et un launcher ouvert sans jouer ne laisse pas vieillir la session.
/// Une fois par compte et par session ; un echec ne bloque pas l'ecran.
pub async fn preparer(c: &Ctx) {
    // Tenu pendant le renouvellement : deux ouvertures de page proches ne doivent
    // pas presenter deux fois le meme jeton tournant a Microsoft.
    static PRET: tokio::sync::Mutex<Option<String>> = tokio::sync::Mutex::const_new(None);
    let mut pret = PRET.lock().await;
    let Some(uuid) = c.store.str("activeAccount") else { return };
    if pret.as_deref() == Some(uuid) {
        return;
    }
    // Relu sous le verrou : un premier passage vient peut-etre de renouveler.
    let c = &Ctx::lire(&c.version);
    let Some(stored) = c.comptes().into_iter().find(|a| a["uuid"] == uuid) else { return };
    if ready(c, &stored).await.is_ok() {
        *pret = Some(uuid.to_string());
    }
}

/// Anciennes sessions de jeu du HUB : revoquees puis retirees, une fois
/// (`purgeHubGameAccounts`). Le compte du HUB n'y perd rien, il vit dans le profil.
pub async fn purger_sessions_hub(c: &Ctx) {
    if c.cfg["auth"]["premiumOnly"] == false {
        return;
    }
    let anciens: Vec<Value> = c.comptes().into_iter().filter(|a| a["type"] == "mojang").collect();
    if anciens.is_empty() {
        return;
    }
    let base = c.cfg["auth"]["baseUrl"].as_str().unwrap_or("");
    for a in &anciens {
        if let Some(t) = c.dechiffrer(a.get("secret")) {
            let _ = net::client().post(format!("{base}/authserver/invalidate")).json(&json!({ "accessToken": t })).timeout(std::time::Duration::from_secs(10)).send().await;
        }
    }
    let _ = magasin::modifier(|m| {
        let mut liste = liste_comptes(m);
        liste.retain(|a| a["type"] != "mojang");
        let actif = m.get("activeAccount").cloned().unwrap_or(Value::Null);
        if !liste.iter().any(|a| a["uuid"] == actif) {
            m.insert("activeAccount".into(), liste.first().map(|a| a["uuid"].clone()).unwrap_or(Value::Null));
        }
        m.insert("accounts".into(), Value::Array(liste));
    });
    journal::write("comptes", &format!("{} ancienne(s) session(s) de jeu du HUB retiree(s)", anciens.len()));
}

/// `ready(stored)` : rend un compte pret a servir, renouvele si besoin. Le jeton
/// Minecraft d'un compte Microsoft ne vit que 24 h : on le renouvelle dix minutes
/// avant l'echeance plutot que de laisser une partie echouer au lancement.
pub async fn ready(c: &Ctx, stored: &Value) -> R<Compte> {
    let kind = stored["type"].as_str().unwrap_or("");
    if kind == "mojang" {
        return Err("Pas encore porté : compte de jeu du HUB (authlib, fermé par auth.premiumOnly)".into());
    }
    let courant = Compte {
        username: stored["username"].as_str().unwrap_or("").to_string(),
        uuid: stored["uuid"].as_str().unwrap_or("").to_string(),
        access_token: c.dechiffrer(stored.get("secret")).unwrap_or_default(),
        xuid: stored["xuid"].as_str().map(String::from),
        client_id: None,
        kind: kind.to_string(),
    };
    if kind != "msa" {
        return Ok(courant);
    }
    let bientot = stored["expiresAt"].as_f64().is_none_or(|e| e == 0.0 || e - (crate::mojang::now_ms() as f64) < 10.0 * 60.0 * 1000.0);
    if !bientot {
        return Ok(courant);
    }
    let client_id = c.cfg["auth"]["clientId"].as_str().unwrap_or("");
    let Some(refresh) = c.dechiffrer(stored.get("refresh")).filter(|r| !r.is_empty()).filter(|_| !client_id.is_empty()) else {
        journal::write("comptes", &format!("jeton de renouvellement illisible pour {} : reconnexion necessaire", courant.username));
        return Err("Session Microsoft expirée : reconnectez ce compte".into());
    };
    let frais = auth::refresh_microsoft(client_id, &refresh).await?;
    enregistrer(&frais)?;
    Ok(Compte { username: frais.username, uuid: frais.uuid, access_token: frais.access_token, xuid: frais.xuid, client_id: None, kind: "msa".into() })
}

/* ------------------------------------------------------------------ HUB */

#[tauri::command]
pub async fn auth_hub(app: AppHandle, webview: Webview, options: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    if let Some(a) = APPAIRAGE.lock().unwrap().take() {
        a.notify_one();
    }
    let c = ctx(&app);
    let hub_url = c.cfg["auth"]["hubUrl"].as_str().unwrap_or("").to_string();
    let repli = options.as_ref().is_some_and(|o| o["fallback"] == true);
    let mut appairage = None;
    if !repli {
        match pair::start_loopback(&hub_url).await {
            Ok(a) => {
                ouvrir_lien(&app, a.url.as_deref().unwrap_or(""));
                let _ = app.emit_to(PRINCIPALE, "auth:pairing", json!({ "mode": "loopback" }));
                appairage = Some(a);
            }
            // Ecoute locale refusee (pare-feu, antivirus) : on bascule sans rien dire
            // au joueur, il verra simplement un code a saisir.
            Err(_) => {}
        }
    }
    let a = match appairage {
        Some(a) => a,
        None => {
            let a = pair::start_code(&hub_url, &client_token(&c), &c.version, &crate::rules::os_description().replace("Windows_NT", "win32")).await?;
            let (code, url) = a.code.clone().unwrap_or_default();
            let _ = app.emit_to(PRINCIPALE, "auth:pairing", json!({ "mode": "code", "code": code, "url": url }));
            ouvrir_lien(&app, &url);
            a
        }
    };
    *APPAIRAGE.lock().unwrap() = Some(a.annule.clone());
    let res = a.resultat.await.map_err(|_| "Annulé".to_string())?;
    *APPAIRAGE.lock().unwrap() = None;
    let jetons = res?;
    if jetons.hub_token.is_empty() {
        return Err("Le HUB n’a pas renvoyé de session : réessayez".into());
    }
    // Un seul jeton d'API par launcher : le precedent est revoque.
    let precedent = c.hub_token();
    if let Some(p) = precedent.as_deref().filter(|p| *p != jetons.hub_token) {
        hub::revoke(&hub_url, Some(p)).await;
    }
    let chiffre = secret::chiffrer(&jetons.hub_token).ok_or("Chiffrement indisponible sur ce poste : impossible de garder la session")?;
    magasin::set("hubToken", chiffre).map_err(|e| net::texte_io(&e))?;
    let profil = hub::fetch_profile(&hub_url, &jetons.hub_token).await.map_err(|e| match e {
        hub::Echec::Jeton => "Jeton du hub refuse".to_string(),
        hub::Echec::Autre(m) => m,
    })?;
    magasin::set("hubProfile", profil.clone()).map_err(|e| net::texte_io(&e))?;
    journal::write("comptes", &format!("profil du HUB relie : {}", profil["username"].as_str().unwrap_or("")));
    sync_instances(&ctx(&app)).await;
    Ok(profil)
}

#[tauri::command]
pub fn auth_cancel_pairing(webview: Webview) -> R<()> {
    expediteur_sur(&webview)?;
    if let Some(a) = APPAIRAGE.lock().unwrap().take() {
        a.notify_one();
    }
    Ok(())
}

/* ------------------------------------------------------------ Microsoft */

#[tauri::command]
pub async fn auth_microsoft(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let client_id = c.cfg["auth"]["clientId"].as_str().filter(|s| !s.is_empty()).ok_or("Aucune application Microsoft n'est configuree (auth.clientId)")?.to_string();
    if let Some(a) = MICROSOFT.lock().unwrap().take() {
        a.notify_one();
    }
    let annule = Arc::new(Notify::new());
    *MICROSOFT.lock().unwrap() = Some(annule.clone());
    let fin = async {
        let code = auth::start_device_code(&client_id).await?;
        let (user_code, url) = (code["user_code"].as_str().unwrap_or(""), code["verification_uri"].as_str().unwrap_or(""));
        let _ = app.emit_to(PRINCIPALE, "auth:code", json!({ "code": user_code, "url": url }));
        ouvrir_lien(&app, url);
        auth::poll_device_code(&client_id, code["device_code"].as_str().unwrap_or(""), code["interval"].as_u64().filter(|i| *i != 0).unwrap_or(5), &annule).await
    }
    .await;
    *MICROSOFT.lock().unwrap() = None;
    let ajoute = fin?;
    enregistrer(&ajoute)?;
    journal::write("comptes", &format!("compte Microsoft ajoute : {}", ajoute.username));
    Ok(json!({ "username": ajoute.username, "uuid": ajoute.uuid, "type": "msa" }))
}

#[tauri::command]
pub fn auth_cancel_microsoft(webview: Webview) -> R<()> {
    expediteur_sur(&webview)?;
    if let Some(a) = MICROSOFT.lock().unwrap().as_ref() {
        a.notify_one();
    }
    Ok(())
}

/* ----------------------------------------------------- bascule, retrait */

/// Bascule d'un compte enregistre a l'autre.
#[tauri::command]
pub async fn accounts_select(app: AppHandle, webview: Webview, uuid: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let stored = c.comptes().into_iter().find(|a| a["uuid"] == uuid.as_str()).ok_or("Compte inconnu")?;
    magasin::set("activeAccount", Value::from(uuid)).map_err(|e| net::texte_io(&e))?;
    let a = ready(&c, &stored).await?;
    Ok(json!({ "username": a.username, "uuid": a.uuid, "type": a.kind }))
}

/// Retire un compte de la machine. Le compte lui-meme n'est pas supprime.
#[tauri::command]
pub fn accounts_remove(app: AppHandle, webview: Webview, uuid: String) -> R<usize> {
    expediteur_sur(&webview)?;
    magasin::modifier(|m| {
        let mut liste = liste_comptes(m);
        liste.retain(|a| a["uuid"] != uuid.as_str());
        m.insert("accounts".into(), Value::Array(liste));
    })
    .map_err(|e| net::texte_io(&e))?;
    magasin::oublier_electron(Some(&uuid));
    let c = ctx(&app);
    if c.store.str("activeAccount") == Some(uuid.as_str()) {
        let suivant = c.comptes_de_jeu().first().map(|a| a["uuid"].clone()).unwrap_or(Value::Null);
        magasin::set("activeAccount", suivant).map_err(|e| net::texte_io(&e))?;
    }
    Ok(c.comptes_de_jeu().len())
}

#[tauri::command]
pub async fn auth_logout(app: AppHandle, webview: Webview) -> R<()> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    hub::revoke(c.cfg["auth"]["hubUrl"].as_str().unwrap_or(""), c.hub_token().as_deref()).await;
    for k in ["hubToken", "hubProfile", "instancesCache", "newsCache", "accounts", "activeAccount"] {
        magasin::delete(k).map_err(|e| net::texte_io(&e))?;
    }
    magasin::oublier_electron(None);
    journal::write("comptes", "deconnexion");
    Ok(())
}

/// Connexion de developpement (compte fictif) et inscription : le mode fictif est
/// refuse dans un build distribue, et l'inscription passe par le serveur
/// d'authentification maison, ferme par `auth.premiumOnly`.
#[tauri::command]
pub fn auth_login(webview: Webview, creds: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let _ = creds;
    Err("Pas encore porté : connexion de développement (fermée dans un build distribué)".into())
}

#[tauri::command]
pub fn auth_register(webview: Webview, form: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let _ = form;
    Err("Pas encore porté : inscription au serveur d'authentification (fermé par auth.premiumOnly)".into())
}
