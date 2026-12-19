//! Portage de `src/core/auth.js` (compte Microsoft) : connexion par code
//! d'appareil, renouvellement sans mot de passe, puis la chaine Xbox Live vers
//! Minecraft. Aucun mot de passe ne transite par le launcher : le joueur valide
//! dans son navigateur.
//!
//! Les comptes de jeu du HUB (Yggdrasil, `authlib`) restent fermes par
//! `auth.premiumOnly` comme dans la version Electron : leur code n'est pas porte
//! tant que ce mode n'est pas rouvert.

use crate::net;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;

const MS_DEVICE: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode";
const MS_TOKEN: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const XBL: &str = "https://user.auth.xboxlive.com/user/authenticate";
const XSTS: &str = "https://xsts.auth.xboxlive.com/xsts/authorize";
const MC_LOGIN: &str = "https://api.minecraftservices.com/authentication/login_with_xbox";
const MC_PROFILE: &str = "https://api.minecraftservices.com/minecraft/profile";
// Le tenant `consumers` est impose par Microsoft pour le scope XboxLive.signin.
const SCOPE: &str = "XboxLive.signin offline_access";

/// Un compte Microsoft pret a servir, avant chiffrement.
#[derive(Clone, Debug)]
pub struct CompteMs {
    pub username: String,
    pub uuid: String,
    pub access_token: String,
    pub expires_at: f64,
    pub xuid: Option<String>,
    pub refresh: String,
}

/// Refus d'Xbox Live, traduits : sans eux le joueur ne voit qu'un nombre a dix chiffres.
fn xerr(code: u64) -> Option<&'static str> {
    Some(match code {
        2148916227 => "Ce compte est banni du Xbox Live.",
        2148916233 => "Ce compte Microsoft n'a pas encore de profil Xbox : ouvrez une fois minecraft.net ou xbox.com pour le creer.",
        2148916235 => "Le Xbox Live n'est pas disponible dans le pays de ce compte.",
        2148916236 | 2148916237 => "Ce compte doit verifier son age sur la page Xbox.",
        2148916238 => "Ce compte est un compte enfant : un adulte doit l'ajouter a une famille Microsoft.",
        _ => return None,
    })
}

/// Erreurs du portail d'identite Microsoft, quand la faute vient de notre configuration.
fn explain_azure(data: &Value) -> String {
    let texte = format!("{} {}", data["error"].as_str().unwrap_or(""), data["error_description"].as_str().unwrap_or(""));
    static A: LazyLock<Regex> = LazyLock::new(|| Regex::new("AADSTS700016").unwrap());
    static B: LazyLock<Regex> = LazyLock::new(|| Regex::new("AADSTS7000218|unauthorized_client").unwrap());
    static C: LazyLock<Regex> = LazyLock::new(|| Regex::new("AADSTS50020|AADSTS9002331").unwrap());
    if A.is_match(&texte) {
        return "L'application Microsoft (auth.clientId) est introuvable : identifiant errone.".into();
    }
    if B.is_match(&texte) {
        return "L'application Microsoft refuse ce type de connexion : activez « Autoriser les flux de clients publics » dans Azure.".into();
    }
    if C.is_match(&texte) {
        return "L'application Microsoft n'accepte pas les comptes personnels : type de compte a corriger dans Azure.".into();
    }
    match data["error"].as_str() {
        Some("expired_token") => "Le code a expire, recommencez.".into(),
        Some("authorization_declined") => "Connexion refusee sur la page Microsoft.".into(),
        Some("invalid_grant") => "Session Microsoft expiree : reconnectez ce compte.".into(),
        _ => {
            let reste = data["error_description"].as_str().filter(|s| !s.is_empty()).or(data["error"].as_str().filter(|s| !s.is_empty())).unwrap_or("erreur inconnue");
            format!("Microsoft : {reste}")
        }
    }
}

struct Reponse {
    status: u16,
    ok: bool,
    data: Value,
}

async fn post_json(url: &str, corps: Value) -> Result<Reponse, String> {
    let res = net::client().post(url).header("Accept", "application/json").json(&corps).timeout(Duration::from_secs(30)).send().await.map_err(|e| net::texte_reqwest(&e))?;
    let status = res.status().as_u16();
    let ok = res.status().is_success();
    Ok(Reponse { status, ok, data: res.json().await.unwrap_or(Value::Object(Default::default())) })
}

async fn post_form(url: &str, params: &[(&str, &str)]) -> Result<Reponse, String> {
    let res = net::client().post(url).form(params).timeout(Duration::from_secs(30)).send().await.map_err(|e| net::texte_reqwest(&e))?;
    let status = res.status().as_u16();
    let ok = res.status().is_success();
    Ok(Reponse { status, ok, data: res.json().await.unwrap_or(Value::Object(Default::default())) })
}

/// Etape 1 : demande un code que le joueur saisit sur microsoft.com/link.
pub async fn start_device_code(client_id: &str) -> Result<Value, String> {
    let r = post_form(MS_DEVICE, &[("client_id", client_id), ("scope", SCOPE)]).await?;
    // Sans ce controle, un identifiant errone affichait « Saisissez le code undefined ».
    if !r.ok || r.data["user_code"].as_str().is_none_or(str::is_empty) {
        return Err(explain_azure(&r.data));
    }
    Ok(r.data)
}

/// Etape 2 : sondage jusqu'a validation, puis chaine Xbox Live -> Minecraft.
pub async fn poll_device_code(client_id: &str, device_code: &str, mut interval: u64, annule: &tokio::sync::Notify) -> Result<CompteMs, String> {
    loop {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(interval)) => {}
            _ = annule.notified() => return Err("Connexion annulée".into()),
        }
        let r = post_form(
            MS_TOKEN,
            &[("grant_type", "urn:ietf:params:oauth:grant-type:device_code"), ("client_id", client_id), ("device_code", device_code)],
        )
        .await?;
        if r.ok {
            return finish_microsoft(r.data["access_token"].as_str().unwrap_or(""), r.data["refresh_token"].as_str().unwrap_or("")).await;
        }
        match r.data["error"].as_str() {
            Some("authorization_pending") => continue,
            Some("slow_down") => {
                interval += 5;
                continue;
            }
            _ => return Err(explain_azure(&r.data)),
        }
    }
}

/// Renouvelle un compte Microsoft sans rien demander au joueur. Microsoft en
/// emet un nouveau jeton de renouvellement a chaque usage : c'est celui-la qu'il
/// faut garder, l'ancien peut cesser de fonctionner.
pub async fn refresh_microsoft(client_id: &str, refresh: &str) -> Result<CompteMs, String> {
    let r = post_form(MS_TOKEN, &[("grant_type", "refresh_token"), ("client_id", client_id), ("refresh_token", refresh), ("scope", SCOPE)]).await?;
    if !r.ok {
        return Err(explain_azure(&r.data));
    }
    let nouveau = r.data["refresh_token"].as_str().filter(|s| !s.is_empty()).unwrap_or(refresh);
    finish_microsoft(r.data["access_token"].as_str().unwrap_or(""), nouveau).await
}

/// `8-4-4-4-12` : l'UUID du profil Minecraft arrive sans tirets.
fn avec_tirets(id: &str) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^(.{8})(.{4})(.{4})(.{4})(.{12})$").unwrap());
    RE.replace(id, "$1-$2-$3-$4-$5").into_owned()
}

async fn finish_microsoft(ms_access: &str, refresh: &str) -> Result<CompteMs, String> {
    // Le prefixe `d=` est requis pour un jeton emis par une application Azure.
    let xbl = post_json(
        XBL,
        json!({ "Properties": { "AuthMethod": "RPS", "SiteName": "user.auth.xboxlive.com", "RpsTicket": format!("d={ms_access}") }, "RelyingParty": "http://auth.xboxlive.com", "TokenType": "JWT" }),
    )
    .await?;
    if !xbl.ok {
        return Err(format!("Xbox Live a refusé la connexion (HTTP {})", xbl.status));
    }
    let xsts = post_json(
        XSTS,
        json!({ "Properties": { "SandboxId": "RETAIL", "UserTokens": [xbl.data["Token"]] }, "RelyingParty": "rp://api.minecraftservices.com/", "TokenType": "JWT" }),
    )
    .await?;
    if !xsts.ok {
        let code = xsts.data["XErr"].as_u64();
        return Err(code.and_then(xerr).map(String::from).unwrap_or_else(|| format!("Xbox Live a refusé la connexion (code {})", code.map(|c| c.to_string()).unwrap_or_else(|| xsts.status.to_string()))));
    }
    let xui = &xsts.data["DisplayClaims"]["xui"][0];
    let uhs = xui["uhs"].as_str().unwrap_or("");
    let xuid = xui["xid"].as_str().map(String::from);
    let mc = post_json(MC_LOGIN, json!({ "identityToken": format!("XBL3.0 x={uhs};{}", xsts.data["Token"].as_str().unwrap_or("")) })).await?;
    // 403 ici, c'est l'application qui n'est pas autorisee a utiliser l'API
    // Minecraft, pas le joueur : l'autorisation se demande a Microsoft par
    // formulaire. Le dire clairement evite de chercher la faute chez le joueur.
    if mc.status == 403 {
        return Err("Cette application n'est pas encore autorisée par Microsoft à utiliser l'API Minecraft.".into());
    }
    if !mc.ok {
        return Err(format!("Minecraft a refusé la connexion (HTTP {})", mc.status));
    }
    let jeton = mc.data["access_token"].as_str().unwrap_or("").to_string();
    let res = net::client().get(MC_PROFILE).bearer_auth(&jeton).timeout(Duration::from_secs(30)).send().await.map_err(|e| net::texte_reqwest(&e))?;
    if res.status().as_u16() == 404 {
        return Err("Ce compte Microsoft ne possède pas Minecraft Java.".into());
    }
    if !res.status().is_success() {
        return Err(format!("Profil Minecraft : HTTP {}", res.status().as_u16()));
    }
    let profil: Value = res.json().await.map_err(|e| net::texte_reqwest(&e))?;
    let duree = mc.data["expires_in"].as_f64().filter(|d| *d != 0.0).unwrap_or(86400.0);
    Ok(CompteMs {
        username: profil["name"].as_str().unwrap_or("").to_string(),
        uuid: avec_tirets(profil["id"].as_str().unwrap_or("")),
        access_token: jeton,
        // Marge d'une minute : mieux vaut renouveler un peu tot qu'echouer au lancement.
        expires_at: crate::mojang::now_ms() as f64 + (duree - 60.0) * 1000.0,
        xuid,
        refresh: refresh.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages() {
        assert_eq!(avec_tirets("0123456789abcdef0123456789abcdef"), "01234567-89ab-cdef-0123-456789abcdef");
        assert!(explain_azure(&json!({ "error": "invalid_grant" })).contains("Session Microsoft expiree"));
        assert!(explain_azure(&json!({ "error_description": "AADSTS700016: x" })).contains("introuvable"));
        assert_eq!(explain_azure(&json!({ "error": "x", "error_description": "boom" })), "Microsoft : boom");
        assert!(xerr(2148916233).is_some() && xerr(1).is_none());
    }
}
