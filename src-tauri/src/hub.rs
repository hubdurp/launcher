//! Portage de `src/core/hub.js` (lectures) : instances, actualites et profil du joueur.
//! Le HUB decide seul de ce qu'un joueur voit.

use crate::net;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;

/// Le slug devient un nom de dossier sur le disque du joueur : on le verifie.
static SLUG: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[a-z0-9][a-z0-9-]{1,38}$").unwrap());

pub enum Echec {
    /// Jeton revoque ou perime.
    Jeton,
    Autre(String),
}

async fn lire(url: String, token: &str) -> Result<Value, Echec> {
    let res = net::client()
        .get(url)
        .bearer_auth(token)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| Echec::Autre(net::texte_reqwest(&e)))?;
    if res.status().as_u16() == 401 {
        return Err(Echec::Jeton);
    }
    if !res.status().is_success() {
        return Err(Echec::Autre(format!("HTTP {}", res.status().as_u16())));
    }
    res.json().await.map_err(|e| Echec::Autre(net::texte_reqwest(&e)))
}

pub async fn fetch_instances(hub: &str, token: &str) -> Result<Vec<Value>, Echec> {
    let v = lire(format!("{hub}/api/launcher/instances"), token).await?;
    Ok(v["instances"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|i| {
            let id = match &i["id"] {
                Value::String(s) => s.clone(),
                o => o.to_string(),
            };
            SLUG.is_match(&id)
        })
        .cloned()
        .collect())
}

/// Seules les images et les liens en https passent.
pub async fn fetch_news(hub: &str, token: &str) -> Result<Vec<Value>, Echec> {
    let v = lire(format!("{hub}/api/launcher/news"), token).await?;
    let https = |u: &Value| u.as_str().filter(|s| s.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://"))).map(Value::from).unwrap_or(Value::Null);
    Ok(v["items"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|n| {
            let mut o = n.as_object().cloned().unwrap_or_default();
            o.insert("image".into(), https(&n["image"]));
            o.insert("url".into(), https(&n["url"]));
            Value::Object(o)
        })
        .collect())
}

pub async fn fetch_profile(hub: &str, token: &str) -> Result<Value, Echec> {
    let v = lire(format!("{hub}/api/launcher/me"), token).await?;
    Ok(json!({ "discordId": v["discordId"], "username": v["username"], "avatar": v["avatar"] }))
}

/* ------------------------------------------------------------- parties */

/// Parties, pour les statistiques des serveurs : debut, signe de vie, fin.
/// Jamais bloquant : si le HUB ne repond pas, la partie se joue quand meme.
pub async fn start_session(hub: &str, token: &str, instance_id: &str, info: Value) -> Option<String> {
    let id = percent_encoding::utf8_percent_encode(instance_id, percent_encoding::NON_ALPHANUMERIC);
    let res = net::client()
        .post(format!("{hub}/api/launcher/instances/{id}/sessions"))
        .bearer_auth(token)
        .timeout(Duration::from_secs(5))
        .json(&info)
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let j: Value = res.json().await.ok()?;
    j["id"].as_str().filter(|s| !s.is_empty()).map(String::from)
}

fn session_url(hub: &str, id: &str) -> String {
    format!("{hub}/api/launcher/sessions/{}", percent_encoding::utf8_percent_encode(id, percent_encoding::NON_ALPHANUMERIC))
}

pub async fn update_session(hub: &str, token: &str, session: &str, action: &str) {
    let _ = net::client().patch(session_url(hub, session)).bearer_auth(token).timeout(Duration::from_secs(5)).json(&json!({ "action": action })).send().await;
}

/// Greffe detectee sur le jeu (voir `launch::Veilleur`), envoyee au HUB pendant
/// la partie : le serveur de jeu la lit a la connexion du joueur. Rend `false`
/// si le HUB ne l'a pas prise, pour que l'appelant puisse reessayer.
pub async fn report_signal(hub: &str, token: &str, session: &str, s: &crate::launch::Signal) -> bool {
    let corps = json!({ "action": "signal", "signal": { "kind": s.id, "line": s.line, "at": s.at } });
    match net::client().patch(session_url(hub, session)).bearer_auth(token).timeout(Duration::from_secs(5)).json(&corps).send().await {
        Ok(r) => r.status().is_success(),
        Err(_) => false,
    }
}

/// Deconnexion : le jeton cesse de fonctionner cote HUB. Un echec n'empeche rien.
pub async fn revoke(hub: &str, token: Option<&str>) {
    let Some(token) = token else { return };
    let _ = net::client().delete(format!("{hub}/api/launcher/token")).bearer_auth(token).timeout(Duration::from_secs(5)).send().await;
}
