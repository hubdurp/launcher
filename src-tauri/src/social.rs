//! Amis du HUB et messagerie : portage de `src/core/friends.js` et de
//! `src/main/chat.js`. Tout passe par le HUB avec le jeton du joueur ; les amis
//! ne viennent pas de Discord, qui reserve sa liste d'amis aux applications
//! qu'il approuve.
//!
//! Rien de ce que renvoie le HUB n'atteint l'interface sans filtre : seules les
//! images en https s'affichent, les identifiants sont verifies avant de fabriquer
//! une adresse, aucun chemin ne vient de l'interface.

use crate::commandes::ctx;
use crate::etat::Ctx;
use crate::{expediteur_sur, net};
use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Webview};

type R<T> = Result<T, String>;

/// Identifiants rendus par le HUB (cuid) : on ne fabrique jamais d'URL avec autre chose.
static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)^[a-z0-9]{10,40}$").unwrap());
static HTTPS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)^https://[^\s"'()\\<>]+$"#).unwrap());
const MODES: [&str; 4] = ["online", "away", "dnd", "invisible"];
const COULEURS_BADGE: [&str; 8] = ["gris", "argent", "ardoise", "or", "emeraude", "azur", "rubis", "amethyste"];

/* ---------------------------------------------------------------- appels */

struct Acces {
    hub: String,
    token: String,
}

/// Sans compte du HUB ou en mode developpement, pas d'amis : la page l'affiche au lieu d'une erreur.
fn acces(c: &Ctx) -> R<Acces> {
    match c.hub_token().filter(|_| !c.mode_local()) {
        Some(token) => Ok(Acces { hub: c.cfg["auth"]["hubUrl"].as_str().unwrap_or("").to_string(), token }),
        None => Err("Connectez-vous au HUB pour retrouver vos amis".into()),
    }
}

enum Corps {
    Aucun,
    Json(Value),
    /// Corps deja forme (type, octets) : envoi d'images.
    Brut(String, Vec<u8>),
}

async fn appel(a: &Acces, methode: &str, chemin: &str, corps: Corps) -> R<Value> {
    let m = reqwest::Method::from_bytes(methode.as_bytes()).map_err(|e| e.to_string())?;
    // Une image de 8 Mo sur une connexion lente ne tient pas en 8 s.
    let delai = if matches!(corps, Corps::Brut(..)) { 90 } else { 8 };
    let mut r = net::client().request(m, format!("{}/api/launcher/friends{chemin}", a.hub)).bearer_auth(&a.token).timeout(Duration::from_secs(delai));
    r = match corps {
        Corps::Aucun => r,
        Corps::Json(v) => r.json(&v),
        Corps::Brut(t, d) => r.header("Content-Type", t).body(d),
    };
    let res = r.send().await.map_err(|e| net::texte_reqwest(&e))?;
    let statut = res.status();
    if statut.as_u16() == 401 {
        return Err("Jeton du hub refuse".into());
    }
    let data: Value = res.json().await.unwrap_or(Value::Object(Map::new()));
    // Le HUB explique ses refus en francais (liste pleine, trop de demandes) : on les relaie tels quels.
    if !statut.is_success() {
        return Err(data["error"].as_str().map(String::from).unwrap_or_else(|| format!("HTTP {}", statut.as_u16())));
    }
    Ok(data)
}

fn check_id(id: &Value) -> R<String> {
    let s = match id {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        v => v.to_string(),
    };
    if ID.is_match(&s) { Ok(s) } else { Err("Identifiant invalide".into()) }
}

fn entier(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_f64).filter(|x| x.fract() == 0.0).map(|x| x as i64)
}

fn check_msg(v: Option<&Value>) -> R<i64> {
    entier(v).filter(|n| *n > 0).ok_or_else(|| "Message introuvable".to_string())
}

fn tronque(s: &str, n: usize) -> String {
    let u: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&u)
}

/// `String(v)` de JavaScript pour ce qui peut arriver de l'interface.
fn texte(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(x) => x.to_string(),
    }
}

/* ------------------------------------------------------------ filtres */

fn https(v: Option<&Value>) -> Value {
    v.and_then(Value::as_str).filter(|u| HTTPS.is_match(u)).map(Value::from).unwrap_or(Value::Null)
}

fn clean_user(u: Option<&Value>) -> Value {
    let Some(o) = u.and_then(Value::as_object) else { return Value::Null };
    let mut o = o.clone();
    o.insert("avatar".into(), https(o.get("avatar")));
    for k in ["avatarUrl", "bannerUrl"] {
        if o.contains_key(k) {
            let v = https(o.get(k));
            o.insert(k.into(), v);
        }
    }
    Value::Object(o)
}

fn clean_profile(p: Value) -> Value {
    let Some(o) = p.as_object() else { return p };
    let mut o = o.clone();
    let bio = o.get("bio").and_then(Value::as_str).map(|b| Value::from(tronque(b, 160))).unwrap_or(Value::Null);
    o.insert("bio".into(), bio);
    for k in ["avatarUrl", "bannerUrl"] {
        let v = https(o.get(k));
        o.insert(k.into(), v);
    }
    Value::Object(o)
}

fn clean_users(m: Option<&Value>) -> Value {
    let mut out = Map::new();
    if let Some(o) = m.and_then(Value::as_object) {
        for (k, u) in o {
            if ID.is_match(k) {
                out.insert(k.clone(), clean_user(Some(u)));
            }
        }
    }
    Value::Object(out)
}

fn clean_message(m: &Value) -> Value {
    let Some(o) = m.as_object() else { return m.clone() };
    let mut o = o.clone();
    let images: Vec<Value> = o
        .get("images")
        .and_then(Value::as_array)
        .map(|l| {
            l.iter()
                .map(|i| json!({ "url": https(i.get("url")), "thumb": https(i.get("thumb")), "w": entier_ou_zero(i.get("w")), "h": entier_ou_zero(i.get("h")) }))
                .filter(|i| !i["url"].is_null())
                .collect()
        })
        .unwrap_or_default();
    o.insert("images".into(), Value::Array(images));
    let reactions: Vec<Value> = o.get("reactions").and_then(Value::as_array).map(|l| l.iter().filter(|r| r["e"].as_str().is_some_and(|e| e.encode_utf16().count() <= 32)).cloned().collect()).unwrap_or_default();
    o.insert("reactions".into(), Value::Array(reactions));
    Value::Object(o)
}

fn entier_ou_zero(v: Option<&Value>) -> Value {
    Value::from(crate::magasin::nombre(v).max(0.0) as u64 * u64::from(crate::magasin::nombre(v).is_finite()))
}

fn clean_messages(l: Option<&Value>) -> Value {
    Value::Array(l.and_then(Value::as_array).map(|l| l.iter().map(clean_message).collect()).unwrap_or_default())
}

/// Logo de groupe : pictogramme (cle courte), image https, couleur #rrggbb.
fn clean_logo(l: Option<&Value>) -> Value {
    static ICONE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[a-z]{1,16}$").unwrap());
    static COULEUR: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)^#[0-9a-f]{6}$").unwrap());
    let Some(o) = l.and_then(Value::as_object) else { return Value::Null };
    json!({
        "icon": o.get("icon").and_then(Value::as_str).filter(|i| ICONE.is_match(i)),
        "image": https(o.get("image")),
        "color": o.get("color").and_then(Value::as_str).filter(|c| COULEUR.is_match(c)).map(str::to_lowercase),
    })
}

fn joinable(l: &mut Value, mine: &[String]) {
    if let Some(a) = l.as_array_mut() {
        for m in a {
            if m["card"]["type"] == "game" {
                let ok = m["card"]["instance"].as_str().is_some_and(|i| mine.iter().any(|x| x == i));
                m["card"]["joinable"] = Value::Bool(ok);
            }
        }
    }
}

fn ma_bibliotheque(c: &Ctx) -> Vec<String> {
    c.instances().iter().filter_map(|i| i["id"].as_str().map(String::from)).collect()
}

/// `{ message, users }` tel que le HUB l'a enregistre.
fn poste(d: &Value, mine: &[String]) -> Value {
    let mut r = json!({ "message": clean_message(&d["message"]), "users": clean_users(d.get("users")) });
    let mut l = Value::Array(vec![r["message"].clone()]);
    joinable(&mut l, mine);
    r["message"] = l[0].clone();
    r
}

/* ----------------------------------------------------------------- amis */

#[tauri::command]
pub async fn friends_snapshot(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let a = acces(&c)?;
    let d = appel(&a, "GET", "", Corps::Aucun).await?;
    // « Rejoindre » n'a de sens que pour un serveur de la bibliotheque du joueur.
    let mine = ma_bibliotheque(&c);
    let amis: Vec<Value> = d["friends"]
        .as_array()
        .map(|l| {
            l.iter()
                .map(|f| {
                    let mut u = clean_user(Some(f));
                    if u["playing"].is_object() {
                        let ok = u["playing"]["instance"].as_str().is_some_and(|i| !i.is_empty() && mine.iter().any(|x| x == i));
                        u["playing"]["joinable"] = Value::Bool(ok);
                    }
                    u
                })
                .collect()
        })
        .unwrap_or_default();
    let demandes = |k: &str| -> Vec<Value> {
        d[k].as_array()
            .map(|l| {
                l.iter()
                    .map(|r| {
                        let mut r = r.clone();
                        if let Some(o) = r.as_object_mut() {
                            let u = clean_user(o.get("user"));
                            o.insert("user".into(), u);
                        }
                        r
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    Ok(json!({ "me": clean_user(d.get("me")), "friends": amis, "incoming": demandes("incoming"), "outgoing": demandes("outgoing") }))
}

#[tauri::command]
pub async fn friends_search(app: AppHandle, webview: Webview, q: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    let q = tronque(texte(q.as_ref()).trim(), 32);
    if q.encode_utf16().count() < 2 {
        return Ok(json!([]));
    }
    let d = appel(&a, "GET", &format!("/search?q={}", enc(&q)), Corps::Aucun).await?;
    Ok(Value::Array(d["results"].as_array().map(|l| l.iter().map(|u| clean_user(Some(u))).collect()).unwrap_or_default()))
}

fn enc(s: &str) -> String {
    // encodeURIComponent laisse intacts A-Z a-z 0-9 - _ . ! ~ * ' ( )
    use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
    const GARDES: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~').remove(b'*').remove(b'\'').remove(b'(').remove(b')');
    utf8_percent_encode(s, GARDES).to_string()
}

#[tauri::command]
pub async fn friends_suggestions(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    let d = appel(&a, "GET", "/suggestions", Corps::Aucun).await?;
    Ok(Value::Array(d["results"].as_array().map(|l| l.iter().map(|u| clean_user(Some(u))).collect()).unwrap_or_default()))
}

/// Rend `sent` ou `friends` (l'autre nous avait deja demande).
#[tauri::command]
pub async fn friends_request(app: AppHandle, webview: Webview, user_id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    check_id(&user_id)?;
    Ok(appel(&a, "POST", "/requests", Corps::Json(json!({ "to": user_id }))).await?["state"].clone())
}

#[tauri::command]
pub async fn friends_respond(app: AppHandle, webview: Webview, id: Value, action: Option<String>) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    let action = action.filter(|x| x == "accept" || x == "decline").ok_or("Action inconnue")?;
    appel(&a, "POST", &format!("/requests/{}", check_id(&id)?), Corps::Json(json!({ "action": action }))).await?;
    Ok(Value::Null)
}

#[tauri::command]
pub async fn friends_cancel(app: AppHandle, webview: Webview, id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    appel(&a, "DELETE", &format!("/requests/{}", check_id(&id)?), Corps::Aucun).await?;
    Ok(Value::Null)
}

#[tauri::command]
pub async fn friends_remove(app: AppHandle, webview: Webview, user_id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    appel(&a, "DELETE", &format!("/{}", check_id(&user_id)?), Corps::Aucun).await?;
    Ok(Value::Null)
}

/// `{ mode?, customStatus? ... }` ; un objet vide ne fait que signaler le launcher ouvert.
pub async fn presence(a: &Acces, change: &Value) -> R<Value> {
    let mut body = Map::new();
    if let Some(m) = change.get("mode") {
        if !m.as_str().is_some_and(|m| MODES.contains(&m)) {
            return Err("Statut inconnu".into());
        }
        body.insert("mode".into(), m.clone());
    }
    if let Some(s) = change.get("customStatus") {
        body.insert("customStatus".into(), if s.is_null() { Value::Null } else { Value::from(tronque(&texte(Some(s)), 80)) });
    }
    if let Some(r) = change.get("friendRequests") {
        if !r.as_str().is_some_and(|r| ["everyone", "fof", "nobody"].contains(&r)) {
            return Err("Réglage inconnu".into());
        }
        body.insert("friendRequests".into(), r.clone());
    }
    if let Some(r) = change.get("groupInvites") {
        if !r.as_str().is_some_and(|r| ["ask", "friends", "nobody"].contains(&r)) {
            return Err("Réglage inconnu".into());
        }
        body.insert("groupInvites".into(), r.clone());
    }
    if let Some(b) = change.get("bio") {
        body.insert("bio".into(), if b.is_null() { Value::Null } else { Value::from(tronque(&texte(Some(b)), 160)) });
    }
    if let Some(b) = change.get("badge") {
        body.insert("badge".into(), if b.is_null() { Value::Null } else { Value::from(tronque(&texte(Some(b)), 16)) });
    }
    if let Some(c) = change.get("badgeColor") {
        if !c.is_null() && !c.as_str().is_some_and(|c| COULEURS_BADGE.contains(&c)) {
            return Err("Couleur de badge inconnue".into());
        }
        body.insert("badgeColor".into(), c.clone());
    }
    Ok(clean_profile(appel(a, "POST", "/presence", Corps::Json(Value::Object(body))).await?))
}

#[tauri::command]
pub async fn friends_presence(app: AppHandle, webview: Webview, change: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    presence(&acces(&ctx(&app))?, &change.unwrap_or(json!({}))).await
}

/// Signe de vie du launcher ouvert, pour que les amis le voient en ligne meme
/// sans ouvrir la page Amis. Silencieux : un HUB injoignable ne gene rien.
pub fn battement(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut tic = tokio::time::interval(Duration::from_secs(60));
        // Au reveil du PC, une seule fois et non un rattrapage de toute la veille.
        tic.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tic.tick().await;
        loop {
            tic.tick().await;
            if let Ok(a) = acces(&ctx(&app)) {
                let _ = presence(&a, &json!({})).await;
            }
        }
    });
}

/* ------------------------------------------------------------ messagerie */

fn clean_poll(d: &Value) -> Value {
    let conversations: Vec<Value> = d["conversations"]
        .as_array()
        .map(|l| {
            l.iter()
                .map(|c| match c.as_object() {
                    Some(o) if o.get("members").is_some_and(Value::is_array) => {
                        let mut o = o.clone();
                        o.insert("logo".into(), clean_logo(c.get("logo")));
                        let membres: Vec<Value> = c["members"].as_array().unwrap().iter().map(|u| clean_user(Some(u))).collect();
                        o.insert("members".into(), Value::Array(membres));
                        let attente: Vec<Value> = c["pending"].as_array().map(|l| l.iter().map(|u| clean_user(Some(u))).collect()).unwrap_or_default();
                        o.insert("pending".into(), Value::Array(attente));
                        Value::Object(o)
                    }
                    _ => c.clone(),
                })
                .collect()
        })
        .unwrap_or_default();
    let invites: Vec<Value> = d["invites"]
        .as_array()
        .map(|l| {
            l.iter()
                .filter(|i| i.is_object() && ID.is_match(&texte(i.get("id"))))
                .map(|i| {
                    let mut i = i.clone();
                    let (logo, par) = (clean_logo(i.get("logo")), clean_user(i.get("by")));
                    i["logo"] = logo;
                    i["by"] = par;
                    i
                })
                .collect()
        })
        .unwrap_or_default();
    let open = match d.get("open").filter(|o| !o.is_null() && o.as_object().is_some_and(|o| !o.is_empty() || true)) {
        Some(o) if o.is_object() => {
            let mut o = o.clone();
            o["messages"] = clean_messages(o.get("messages"));
            o["changed"] = clean_messages(o.get("changed"));
            let users = clean_users(o.get("users"));
            o["users"] = users;
            let frappe: Vec<Value> = o["typing"].as_array().map(|l| l.iter().filter(|x| ID.is_match(&texte(Some(x)))).cloned().collect()).unwrap_or_default();
            o["typing"] = Value::Array(frappe);
            o
        }
        _ => Value::Null,
    };
    json!({ "unread": crate::magasin::nombre(d.get("unread")).max(0.0) as u64, "conversations": conversations, "invites": invites, "open": open })
}

async fn poll(a: &Acces, opts: &Value) -> R<Value> {
    let mut q: Vec<String> = vec![];
    let ouvert = opts.get("open").filter(|o| !o.is_null() && o.as_str() != Some("") && **o != Value::Bool(false) && entier(Some(o)) != Some(0));
    if let Some(o) = ouvert {
        q.push(format!("open={}", enc(&check_id(o)?)));
    }
    if let Some(s) = entier(opts.get("since")).filter(|s| *s >= 0) {
        q.push(format!("since={s}"));
    }
    if let (Some(_), Some(r)) = (ouvert, entier(opts.get("rev")).filter(|r| *r >= 0)) {
        q.push(format!("rev={r}"));
    }
    let s = if q.is_empty() { String::new() } else { format!("?{}", q.join("&")) };
    Ok(clean_poll(&appel(a, "GET", &format!("/messages{s}"), Corps::Aucun).await?))
}

#[tauri::command]
pub async fn friends_chat_poll(app: AppHandle, webview: Webview, opts: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    poll(&acces(&ctx(&app))?, &opts.unwrap_or(json!({}))).await
}

#[tauri::command]
pub async fn chat_poll(app: AppHandle, webview: Webview, opts: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let mut r = poll(&acces(&c)?, &opts.unwrap_or(json!({}))).await?;
    if r["open"].is_object() {
        let mine = ma_bibliotheque(&c);
        joinable(&mut r["open"]["messages"], &mine);
        joinable(&mut r["open"]["changed"], &mine);
    }
    Ok(r)
}

/// Conversation avec un ami, creee au besoin. Rend son identifiant.
#[tauri::command]
pub async fn friends_chat_open(app: AppHandle, webview: Webview, friend_id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    check_id(&friend_id)?;
    Ok(appel(&a, "POST", "/messages", Corps::Json(json!({ "to": friend_id }))).await?["id"].clone())
}

async fn historique(a: &Acces, id: &Value, avant: Option<&Value>) -> R<Value> {
    let b = entier(avant).filter(|b| *b > 0).map(|b| format!("?before={b}")).unwrap_or_default();
    let mut d = appel(a, "GET", &format!("/messages/{}{b}", check_id(id)?), Corps::Aucun).await?;
    if let Some(o) = d.as_object_mut() {
        let (m, u) = (clean_messages(o.get("messages")), clean_users(o.get("users")));
        o.insert("messages".into(), m);
        o.insert("users".into(), u);
    }
    Ok(d)
}

#[tauri::command]
pub async fn friends_chat_history(app: AppHandle, webview: Webview, id: Value, before: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    historique(&acces(&ctx(&app))?, &id, before.as_ref()).await
}

#[tauri::command]
pub async fn chat_history(app: AppHandle, webview: Webview, id: Value, before: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let mut r = historique(&acces(&c)?, &id, before.as_ref()).await?;
    joinable(&mut r["messages"], &ma_bibliotheque(&c));
    Ok(r)
}

/// `{ text, replyTo?, game? }` ; rend `{ message, users }`.
async fn poster(a: &Acces, id: &Value, p: &Value) -> R<Value> {
    static JEU: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)^[a-z0-9][a-z0-9-]{1,59}$").unwrap());
    let t = texte(p.get("text"));
    let jeu = p.get("game").and_then(Value::as_str).filter(|g| JEU.is_match(g));
    if t.trim().is_empty() && jeu.is_none() {
        return Err("Message vide".into());
    }
    let mut corps = Map::new();
    corps.insert("text".into(), Value::from(tronque(&t, 1200)));
    if let Some(r) = entier(p.get("replyTo")).filter(|r| *r > 0) {
        corps.insert("replyTo".into(), Value::from(r));
    }
    if let Some(g) = jeu {
        corps.insert("game".into(), Value::from(g));
    }
    appel(a, "POST", &format!("/messages/{}", check_id(id)?), Corps::Json(Value::Object(corps))).await
}

#[tauri::command]
pub async fn friends_chat_send(app: AppHandle, webview: Webview, id: Value, text: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let d = poster(&acces(&ctx(&app))?, &id, &json!({ "text": text })).await?;
    Ok(clean_message(&d["message"]))
}

#[tauri::command]
pub async fn chat_post(app: AppHandle, webview: Webview, id: Value, payload: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let d = poster(&acces(&c)?, &id, &payload.unwrap_or(json!({}))).await?;
    Ok(poste(&d, &ma_bibliotheque(&c)))
}

/* --------------------------------------------------------------- groupes */

#[tauri::command]
pub async fn friends_group_create(app: AppHandle, webview: Webview, name: Option<Value>, members: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    let ids: Vec<Value> = members.as_ref().and_then(Value::as_array).map(|l| l.iter().filter(|m| ID.is_match(&texte(Some(m)))).cloned().collect()).unwrap_or_default();
    Ok(appel(&a, "POST", "/groups", Corps::Json(json!({ "name": tronque(&texte(name.as_ref()), 40), "members": ids }))).await?["id"].clone())
}

#[tauri::command]
pub async fn friends_group_rename(app: AppHandle, webview: Webview, id: Value, name: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    appel(&a, "PATCH", &format!("/groups/{}", check_id(&id)?), Corps::Json(json!({ "name": tronque(&texte(name.as_ref()), 40) }))).await?;
    Ok(Value::Null)
}

#[tauri::command]
pub async fn friends_group_invite(app: AppHandle, webview: Webview, id: Value, user_id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    check_id(&user_id)?;
    appel(&a, "POST", &format!("/groups/{}/members", check_id(&id)?), Corps::Json(json!({ "userId": user_id }))).await?;
    Ok(Value::Null)
}

#[tauri::command]
pub async fn friends_group_leave(app: AppHandle, webview: Webview, id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    appel(&a, "DELETE", &format!("/groups/{}/members", check_id(&id)?), Corps::Aucun).await?;
    Ok(Value::Null)
}

/// Invitation de groupe recue : `accept` ou `decline`.
#[tauri::command]
pub async fn chat_group_respond(app: AppHandle, webview: Webview, id: Value, action: Option<String>) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    let action = action.filter(|x| x == "accept" || x == "decline").ok_or("Action inconnue")?;
    appel(&a, "POST", &format!("/groups/{}/invite", check_id(&id)?), Corps::Json(json!({ "action": action }))).await?;
    Ok(Value::Null)
}

/// Pictogramme et couleur du groupe : `{ icon?, color? }`, null pour revenir a l'initiale.
#[tauri::command]
pub async fn chat_group_look(app: AppHandle, webview: Webview, id: Value, look: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    static COULEUR: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)^#[0-9a-f]{6}$").unwrap());
    let a = acces(&ctx(&app))?;
    let look = look.unwrap_or(json!({}));
    let mut corps = Map::new();
    if let Some(i) = look.get("icon") {
        corps.insert("icon".into(), if i.is_null() { Value::Null } else { Value::from(tronque(&texte(Some(i)), 80)) });
    }
    if let Some(c) = look.get("color") {
        if c.is_null() {
            corps.insert("color".into(), Value::Null);
        } else if COULEUR.is_match(&texte(Some(c))) {
            corps.insert("color".into(), Value::from(texte(Some(c)).to_lowercase()));
        } else {
            return Err("Couleur invalide".into());
        }
    }
    let r = appel(&a, "PATCH", &format!("/groups/{}/logo", check_id(&id)?), Corps::Json(Value::Object(corps))).await?;
    Ok(clean_logo(Some(&r)))
}

/* ---------------------------------------------------------------- images */

const MAX_IMAGE: usize = 8 * 1024 * 1024;
const MAX_CORPS: usize = 9 * 1024 * 1024;
/// Sous la limite d'un message (9 Mo), avec la marge de l'enveloppe multipart.
const MAX_LOT: usize = (8.8 * 1024.0 * 1024.0) as usize;

/// Type reel d'apres les premiers octets ; le HUB refait la meme verification.
fn sniff(b: &[u8]) -> Option<&'static str> {
    if b.len() < 12 {
        return None;
    }
    if b[..4] == [0x89, 0x50, 0x4e, 0x47] {
        Some("png")
    } else if b[..3] == [0xff, 0xd8, 0xff] {
        Some("jpg")
    } else if b[..4] == [0x47, 0x49, 0x46, 0x38] {
        Some("gif")
    } else if &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

fn type_mime(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "webp" => "image/webp",
        _ => "image/gif",
    }
}

/// Verifie une image avant envoi ; rend son extension ou une erreur lisible.
fn check_image(b: &[u8]) -> R<&'static str> {
    if b.is_empty() {
        return Err("Image vide".into());
    }
    if b.len() > MAX_IMAGE {
        return Err("Image trop lourde (8 Mo au plus)".into());
    }
    sniff(b).ok_or_else(|| "Format refusé : png, jpg, webp ou gif".to_string())
}

/// Une capture 4K en PNG depasse vite 8 Mo : elle repart en JPEG, puis reduite
/// si besoin. Les GIF restent tels quels (l'animation compte plus).
fn alleger(buf: Vec<u8>) -> Vec<u8> {
    if buf.len() <= MAX_IMAGE || sniff(&buf) == Some("gif") {
        return buf;
    }
    let Ok(mut img) = image::load_from_memory(&buf) else { return buf };
    let coder = |i: &image::DynamicImage, q: u8| {
        let mut o = Vec::new();
        let _ = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut o, q).encode_image(&i.to_rgb8());
        o
    };
    let mut sortie = coder(&img, 90);
    for _ in 0..4 {
        if sortie.len() <= MAX_IMAGE {
            break;
        }
        let (w, h) = (img.width(), img.height());
        img = img.resize((w as f64 * 0.75).round() as u32, (h as f64 * 0.75).round() as u32, image::imageops::FilterType::Lanczos3);
        sortie = coder(&img, 85);
    }
    sortie
}

fn lots(l: Vec<Vec<u8>>) -> Vec<Vec<Vec<u8>>> {
    let (mut out, mut cur, mut taille) = (vec![], vec![], 0usize);
    for b in l {
        if !cur.is_empty() && (cur.len() >= 4 || taille + b.len() > MAX_LOT) {
            out.push(std::mem::take(&mut cur));
            taille = 0;
        }
        taille += b.len();
        cur.push(b);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Images (4 au plus) et texte facultatif, en un seul formulaire multipart forme
/// ici : la taille exacte part dans Content-Length, que le HUB exige.
async fn envoyer_images(a: &Acces, id: &Value, images: &[Vec<u8>], p: &Value) -> R<Value> {
    let l: Vec<&Vec<u8>> = images.iter().take(4).collect();
    if l.is_empty() {
        return Err("Aucune image".into());
    }
    let exts: Vec<&str> = l.iter().map(|b| check_image(b)).collect::<R<_>>()?;
    let limite = format!("----hub{:x}{:x}", crate::mojang::now_ms(), rand::random::<u32>());
    let mut corps: Vec<u8> = vec![];
    let mut champ = |nom: &str, valeur: &str| corps.extend(format!("--{limite}\r\nContent-Disposition: form-data; name=\"{nom}\"\r\n\r\n{valeur}\r\n").as_bytes());
    let t = tronque(&texte(p.get("text")), 1200);
    if !t.trim().is_empty() {
        champ("text", &t);
    }
    if let Some(r) = entier(p.get("replyTo")).filter(|r| *r > 0) {
        champ("replyTo", &r.to_string());
    }
    for (i, (b, ext)) in l.iter().zip(&exts).enumerate() {
        corps.extend(format!("--{limite}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"image-{}.{ext}\"\r\nContent-Type: {}\r\n\r\n", i + 1, type_mime(ext)).as_bytes());
        corps.extend(b.iter());
        corps.extend(b"\r\n");
    }
    corps.extend(format!("--{limite}--\r\n").as_bytes());
    if corps.len() > MAX_CORPS {
        return Err("Envoi trop lourd (9 Mo au plus par message)".into());
    }
    appel(a, "POST", &format!("/messages/{}/images", check_id(id)?), Corps::Brut(format!("multipart/form-data; boundary={limite}"), corps)).await
}

fn octets(v: Option<&Value>) -> Option<Vec<u8>> {
    STANDARD.decode(v?.as_str()?).ok()
}

static CAPTURE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[A-Za-z0-9_ .()-]{1,120}\.(png|jpe?g)$").unwrap());

fn dossier_captures(c: &Ctx, instance: &str) -> R<std::path::PathBuf> {
    if !ma_bibliotheque(c).iter().any(|i| i == instance) {
        return Err("Serveur inconnu".into());
    }
    Ok(crate::paths::layout(instance).instance.join("screenshots"))
}

async fn lire_capture(c: &Ctx, instance: &str, nom: &str) -> R<Vec<u8>> {
    if !CAPTURE.is_match(nom) {
        return Err("Capture introuvable".into());
    }
    let dir = dossier_captures(c, instance)?;
    tokio::fs::read(dir.join(nom)).await.map_err(|_| "Capture introuvable".to_string())
}

/// `items` : `{ data }` (octets en base64) ou `{ screenshot: { instance, name } }`.
/// Plus de quatre images, ou trop lourdes ensemble : plusieurs messages, le texte
/// et la citation partent avec le premier. Rend la liste des envois.
#[tauri::command]
pub async fn chat_images(app: AppHandle, webview: Webview, id: Value, items: Option<Value>, payload: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let a = acces(&c)?;
    let mut liste = vec![];
    for it in items.as_ref().and_then(Value::as_array).into_iter().flatten().take(10) {
        let brut = if it["screenshot"].is_object() {
            Some(lire_capture(&c, &texte(it["screenshot"].get("instance")), &texte(it["screenshot"].get("name"))).await?)
        } else {
            octets(it.get("data"))
        };
        if let Some(b) = brut {
            liste.push(alleger(b));
        }
    }
    let payload = payload.unwrap_or(json!({}));
    let mine = ma_bibliotheque(&c);
    let mut sortie = vec![];
    let mut premier = true;
    for lot in lots(liste) {
        let vide = json!({});
        let d = envoyer_images(&a, &id, &lot, if premier { &payload } else { &vide }).await?;
        sortie.push(poste(&d, &mine));
        premier = false;
    }
    Ok(Value::Array(sortie))
}

#[tauri::command]
pub async fn chat_edit(app: AppHandle, webview: Webview, id: Value, message_id: Value, text: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let a = acces(&c)?;
    let d = appel(&a, "PATCH", &format!("/messages/{}/{}", check_id(&id)?, check_msg(Some(&message_id))?), Corps::Json(json!({ "text": tronque(&texte(text.as_ref()), 1200) }))).await?;
    Ok(poste(&d, &ma_bibliotheque(&c)))
}

#[tauri::command]
pub async fn chat_delete(app: AppHandle, webview: Webview, id: Value, message_id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    appel(&a, "DELETE", &format!("/messages/{}/{}", check_id(&id)?, check_msg(Some(&message_id))?), Corps::Aucun).await?;
    Ok(Value::Null)
}

#[tauri::command]
pub async fn chat_react(app: AppHandle, webview: Webview, id: Value, message_id: Value, emoji: Option<Value>, on: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    let e = texte(emoji.as_ref());
    if e.is_empty() || e.encode_utf16().count() > 32 {
        return Err("Réaction invalide".into());
    }
    let (chemin, mid) = (check_id(&id)?, check_msg(Some(&message_id))?);
    appel(&a, "POST", &format!("/messages/{chemin}/{mid}/reactions"), Corps::Json(json!({ "emoji": e, "on": on.as_ref() != Some(&Value::Bool(false)) }))).await?;
    Ok(Value::Null)
}

#[tauri::command]
pub async fn chat_typing(app: AppHandle, webview: Webview, id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    appel(&a, "POST", &format!("/messages/{}/typing", check_id(&id)?), Corps::Json(json!({}))).await?;
    Ok(Value::Null)
}

/// Transfert du message de `from_id` vers `to_id`, avec un commentaire facultatif.
/// Le HUB verifie l'acces aux deux conversations.
#[tauri::command]
pub async fn chat_forward(app: AppHandle, webview: Webview, to_id: Value, from_id: Value, message_id: Value, text: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let a = acces(&c)?;
    let (vers, de, mid) = (check_id(&to_id)?, check_id(&from_id)?, check_msg(Some(&message_id))?);
    let d = appel(&a, "POST", &format!("/messages/{vers}/forward"), Corps::Json(json!({ "from": de, "message": mid, "text": tronque(&texte(text.as_ref()), 1200) }))).await?;
    let mine = ma_bibliotheque(&c);
    Ok(Value::Array(d.as_array().map(|l| l.iter().map(|r| poste(r, &mine)).collect()).unwrap_or_default()))
}

/// Carte de profil d'un ami ou d'un membre d'un groupe partage.
#[tauri::command]
pub async fn chat_player(app: AppHandle, webview: Webview, user_id: Value) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let a = acces(&c)?;
    let d = appel(&a, "GET", &format!("/users/{}", check_id(&user_id)?), Corps::Aucun).await?;
    let mut u = clean_user(Some(&d));
    if !u.is_object() {
        u = json!({});
    }
    let bio = u["bio"].as_str().map(|b| Value::from(tronque(b, 160))).unwrap_or(Value::Null);
    u["bio"] = bio;
    let amis: Vec<Value> = d["mutualFriends"]["users"].as_array().map(|l| l.iter().map(|x| clean_user(Some(x))).filter(|x| !x.is_null()).collect()).unwrap_or_default();
    u["mutualFriends"] = json!({ "count": crate::magasin::nombre(d["mutualFriends"].get("count")).max(0.0) as u64, "users": amis });
    let serveurs: Vec<Value> = d["mutualServers"].as_array().map(|l| l.iter().filter(|s| s["name"].is_string()).cloned().collect()).unwrap_or_default();
    u["mutualServers"] = Value::Array(serveurs);
    // Meme regle que la liste d'amis : « Rejoindre » seulement pour un serveur de la bibliotheque.
    if u["playing"].is_object() {
        let mine = ma_bibliotheque(&c);
        let ok = u["playing"]["instance"].as_str().is_some_and(|i| !i.is_empty() && mine.iter().any(|x| x == i));
        u["playing"]["joinable"] = Value::Bool(ok);
    }
    Ok(u)
}

/// Carte d'un lien : invitation Discord, apercu de page, ou `{ kind: 'none' }`.
#[tauri::command]
pub async fn chat_link(app: AppHandle, webview: Webview, url: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    let u = texte(url.as_ref());
    if !u.to_lowercase().starts_with("http://") && !u.to_lowercase().starts_with("https://") || u.encode_utf16().count() > 2000 {
        return Ok(json!({ "kind": "none" }));
    }
    let mut d = appel(&a, "GET", &format!("/links?url={}", enc(&u)), Corps::Aucun).await?;
    if d["kind"] == "discord" {
        let i = https(d.get("icon"));
        d["icon"] = i;
    }
    Ok(d)
}

/// Partie en cours, pour l'invitation : seulement un serveur de la bibliotheque.
#[tauri::command]
pub fn chat_my_game(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    let act = crate::commandes::ACTIVITE.lock().unwrap().clone();
    let Some(id) = act.as_ref().and_then(|a| a["id"].as_str()).map(String::from) else { return Ok(Value::Null) };
    Ok(ctx(&app).instances().iter().find(|i| i["id"] == id.as_str()).map(|i| json!({ "id": i["id"], "name": i["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(&id) })).unwrap_or(Value::Null))
}

/* --------------------------------------------------------------- profil */

async fn image_profil(a: &Acces, kind: &str, data: Option<Vec<u8>>) -> R<Value> {
    if kind != "avatar" && kind != "banner" {
        return Err("Image inconnue".into());
    }
    let Some(b) = data else { return Ok(clean_profile(appel(a, "DELETE", &format!("/profile/{kind}"), Corps::Aucun).await?)) };
    let ext = check_image(&b)?;
    if kind == "banner" && ext == "gif" {
        return Err("GIF refusé pour la bannière".into());
    }
    Ok(clean_profile(appel(a, "POST", &format!("/profile/{kind}"), Corps::Brut(type_mime(ext).into(), b)).await?))
}

/// `data_url` : image en data: (choisie dans la page), ou null pour la retirer.
#[tauri::command]
pub async fn chat_profile_image(app: AppHandle, webview: Webview, kind: String, data_url: Option<String>) -> R<Value> {
    expediteur_sur(&webview)?;
    static DATA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^data:image/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$").unwrap());
    let a = acces(&ctx(&app))?;
    let Some(d) = data_url else { return image_profil(&a, &kind, None).await };
    let m = DATA.captures(&d).ok_or("Format refusé : png, jpg, webp ou gif")?;
    image_profil(&a, &kind, Some(STANDARD.decode(&m[2]).map_err(|_| "Format refusé : png, jpg, webp ou gif".to_string())?)).await
}

/// Selecteur natif : choisit l'image, l'envoie, rend le profil (null si annule).
#[tauri::command]
pub async fn chat_choose_profile_image(app: AppHandle, webview: Webview, kind: String) -> R<Value> {
    expediteur_sur(&webview)?;
    use tauri_plugin_dialog::DialogExt;
    if kind != "avatar" && kind != "banner" {
        return Err("Image inconnue".into());
    }
    let a = acces(&ctx(&app))?;
    let exts: &[&str] = if kind == "avatar" { &["png", "jpg", "jpeg", "webp", "gif"] } else { &["png", "jpg", "jpeg", "webp"] };
    let titre = if kind == "avatar" { "Avatar" } else { "Bannière" };
    let choix = {
        let app = app.clone();
        let exts = exts.to_vec();
        tauri::async_runtime::spawn_blocking(move || app.dialog().file().set_title(titre).add_filter("Images", &exts).blocking_pick_file()).await.map_err(|e| e.to_string())?
    };
    let Some(f) = choix else { return Ok(Value::Null) };
    let chemin = f.into_path().map_err(|e| e.to_string())?;
    let meta = tokio::fs::metadata(&chemin).await.map_err(|e| net::texte_io(&e))?;
    if meta.len() as usize > MAX_IMAGE {
        return Err("Image trop lourde (8 Mo au plus)".into());
    }
    image_profil(&a, &kind, Some(tokio::fs::read(&chemin).await.map_err(|e| net::texte_io(&e))?)).await
}

/// Image comme logo du groupe : recadree et reencodee par le HUB.
#[tauri::command]
pub async fn chat_group_logo(app: AppHandle, webview: Webview, id: Value, data: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let a = acces(&ctx(&app))?;
    let b = octets(data.as_ref()).unwrap_or_default();
    let ext = check_image(&b)?;
    if b.len() > 4 * 1024 * 1024 {
        return Err("Image trop lourde (4 Mo au plus)".into());
    }
    let r = appel(&a, "POST", &format!("/groups/{}/logo", check_id(&id)?), Corps::Brut(type_mime(ext).into(), b)).await?;
    Ok(clean_logo(Some(&r)))
}

/* ------------------------------------------------------------- captures */

const MAX_CAPTURES: usize = 240;
const MAX_MINIATURES: usize = 600;
static MINIATURES: LazyLock<Mutex<HashMap<String, Value>>> = LazyLock::new(Default::default);

/// Miniature de la galerie : petite image JPEG en data:, gardee en memoire par
/// fichier et date de modification. L'interface ne recoit jamais le fichier complet pour la grille.
fn miniature(file: &std::path::Path, mtime: f64) -> Value {
    let cle = format!("{}|{mtime}", file.display());
    if let Some(v) = MINIATURES.lock().unwrap().get(&cle) {
        return v.clone();
    }
    let url = image::open(file)
        .ok()
        .map(|i| {
            let (w, h) = (256u32, ((i.height() as f64) * 256.0 / i.width().max(1) as f64).round().max(1.0) as u32);
            let petite = i.resize_exact(w, h, image::imageops::FilterType::Lanczos3);
            let mut o = Vec::new();
            let _ = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut o, 72).encode_image(&petite.to_rgb8());
            Value::from(format!("data:image/jpeg;base64,{}", STANDARD.encode(o)))
        })
        .unwrap_or(Value::Null);
    let mut g = MINIATURES.lock().unwrap();
    if g.len() >= MAX_MINIATURES {
        if let Some(k) = g.keys().next().cloned() {
            g.remove(&k);
        }
    }
    g.insert(cle, url.clone());
    url
}

/// Captures d'un serveur, les plus recentes d'abord, prises seulement dans son dossier screenshots.
fn lister_captures(c: &Ctx, id: &str) -> R<Vec<(String, f64, u64)>> {
    let dir = dossier_captures(c, id)?;
    let mut l: Vec<(String, f64, u64)> = std::fs::read_dir(&dir)
        .map(|r| {
            r.flatten()
                .filter_map(|e| {
                    let n = e.file_name().to_string_lossy().into_owned();
                    let m = e.metadata().ok()?;
                    (m.is_file() && CAPTURE.is_match(&n)).then(|| (n, crate::state::mtime_ms(&m), m.len()))
                })
                .collect()
        })
        .unwrap_or_default();
    l.sort_by(|x, y| y.1.partial_cmp(&x.1).unwrap_or(std::cmp::Ordering::Equal));
    Ok(l)
}

/// Galerie : captures d'un serveur (sans choix, celui dont la capture est la plus
/// recente), `limit` au plus, avec miniatures et liste des serveurs.
#[tauri::command]
pub async fn chat_screenshots(app: AppHandle, webview: Webview, wanted: Option<String>, limit: Option<Value>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let lib: Vec<Value> = c.instances().iter().map(|i| json!({ "id": i["id"], "name": i["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(i["id"].as_str().unwrap_or("")) })).collect();
    let ids: Vec<String> = lib.iter().filter_map(|i| i["id"].as_str().map(String::from)).collect();
    let max = crate::magasin::nombre(limit.as_ref()).max(0.0);
    let max = if max == 0.0 { 48.0 } else { max };
    let max = (max.min(MAX_CAPTURES as f64)).max(12.0) as usize;
    let (instance, tout) = match wanted.filter(|w| ids.contains(w)) {
        Some(w) => {
            let l = lister_captures(&c, &w)?;
            (Some(w), l)
        }
        None => {
            let mut meilleur: Option<(String, Vec<(String, f64, u64)>)> = None;
            for i in &ids {
                let l = lister_captures(&c, i)?;
                if !l.is_empty() && meilleur.as_ref().is_none_or(|b| l[0].1 > b.1[0].1) {
                    meilleur = Some((i.clone(), l));
                }
            }
            match meilleur {
                Some((i, l)) => (Some(i), l),
                None => (ids.first().cloned(), vec![]),
            }
        }
    };
    let dir = instance.as_deref().map(|i| dossier_captures(&c, i)).transpose()?;
    let plus = tout.len() > max;
    let items = tauri::async_runtime::spawn_blocking(move || {
        tout.into_iter()
            .take(max)
            .map(|(n, at, size)| {
                let thumb = dir.as_ref().map(|d| miniature(&d.join(&n), at)).unwrap_or(Value::Null);
                json!({ "name": n, "at": at, "size": size, "thumb": thumb })
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(json!({ "instances": lib, "instance": instance, "items": items, "more": plus }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filtres() {
        assert_eq!(https(Some(&json!("https://x.fr/a.png"))), json!("https://x.fr/a.png"));
        assert_eq!(https(Some(&json!("https://x.fr/a\".png"))), Value::Null);
        assert_eq!(https(Some(&json!("http://x.fr"))), Value::Null);
        let u = clean_user(Some(&json!({ "id": "a", "avatar": "javascript:1", "bannerUrl": "https://ok.fr/b" })));
        assert_eq!(u["avatar"], Value::Null);
        assert_eq!(u["bannerUrl"], "https://ok.fr/b");
        assert!(u.get("avatarUrl").is_none());
        assert!(check_id(&json!("abcdefghij1")).is_ok());
        assert!(check_id(&json!("../x")).is_err() && check_id(&json!("court")).is_err());
        let m = clean_message(&json!({ "images": [{ "url": "https://a.fr/i.png", "thumb": "x", "w": "12", "h": 3 }, { "url": "http://nope" }], "reactions": [{ "e": "👍" }, { "e": "x".repeat(40) }] }));
        assert_eq!(m["images"], json!([{ "url": "https://a.fr/i.png", "thumb": null, "w": 12, "h": 3 }]));
        assert_eq!(m["reactions"].as_array().unwrap().len(), 1);
        assert_eq!(clean_logo(Some(&json!({ "icon": "Bad!", "color": "#ABCDEF" }))), json!({ "icon": null, "image": null, "color": "#abcdef" }));
        assert_eq!(enc("é a&b"), "%C3%A9%20a%26b");
    }

    #[test]
    fn images() {
        let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
        assert_eq!(check_image(&png), Ok("png"));
        assert!(check_image(&[1, 2, 3]).is_err() && check_image(&[]).is_err());
        let lots = lots(vec![vec![0; 5], vec![0; 5], vec![0; 5], vec![0; 5], vec![0; 5]]);
        assert_eq!(lots.iter().map(Vec::len).collect::<Vec<_>>(), vec![4, 1]);
    }
}
