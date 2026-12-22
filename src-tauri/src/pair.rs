//! Portage de `src/core/pair.js` : appairage du launcher avec le compte du HUB.
//!
//! Deux chemins. La boucle locale est la voie normale : le launcher ecoute sur
//! 127.0.0.1, le navigateur du systeme fait l'authentification Discord et lui
//! renvoie un code (RFC 8252). Le code a saisir sert de repli : certains
//! pare-feux interdisent l'ecoute locale, et il permet de valider depuis un
//! telephone. Le mot de passe n'existe nulle part dans la chaine.

use crate::net;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Notify};

const LOOPBACK_TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Debug)]
pub struct Jetons {
    pub hub_token: String,
}

pub struct Appairage {
    /// Adresse a ouvrir dans le navigateur (boucle locale).
    pub url: Option<String>,
    /// Code a saisir et page de validation (repli).
    pub code: Option<(String, String)>,
    pub resultat: oneshot::Receiver<Result<Jetons, String>>,
    pub annule: Arc<Notify>,
}

fn aleatoire_b64(n: usize) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let mut octets = vec![0u8; n];
    for o in octets.iter_mut() {
        *o = rand::random();
    }
    URL_SAFE_NO_PAD.encode(octets)
}

/// Comparaison a temps constant, sur des chaines de longueur libre.
fn meme_etat(a: &str, b: &str) -> bool {
    let (x, y) = (a.as_bytes(), b.as_bytes());
    x.len() == y.len() && x.iter().zip(y).fold(0u8, |acc, (p, q)| acc | (p ^ q)) == 0
}

/// Echange le code de retour de la boucle locale contre les jetons. Le HUB ne
/// met plus le jeton dans l'URL de 127.0.0.1 (historique du navigateur,
/// extensions) : seulement un code a usage unique de 60 s, echange ici en POST.
async fn claim_code(hub: &str, code: &str) -> Result<String, String> {
    let res = net::client().post(format!("{hub}/api/launcher/claim")).json(&json!({ "pollSecret": code })).timeout(Duration::from_secs(30)).send().await.map_err(|_| "Le HUB a refusé le code de connexion".to_string())?;
    let data: Value = res.json().await.unwrap_or(Value::Null);
    match (data["status"].as_str(), data["hubToken"].as_str().filter(|t| !t.is_empty())) {
        (Some("ok"), Some(t)) => Ok(t.to_string()),
        _ => Err("Le HUB a refusé le code de connexion".into()),
    }
}

fn page(titre: &str, message: &str) -> String {
    format!(
        "<!doctype html><meta charset=\"utf-8\"><title>{titre}</title>\n<body style=\"font:16px/1.6 system-ui;background:#0f1116;color:#e8eaf0;display:grid;place-items:center;height:100vh;margin:0\">\n<div style=\"text-align:center\"><h1 style=\"font-size:20px\">{titre}</h1><p style=\"opacity:.7\">{message}</p></div>"
    )
}

async fn repondre(flux: &mut tokio::net::TcpStream, statut: &str, corps: &str) {
    let tete = format!("HTTP/1.1 {statut}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", corps.len());
    let _ = flux.write_all(tete.as_bytes()).await;
    let _ = flux.write_all(corps.as_bytes()).await;
    let _ = flux.shutdown().await;
}

/// Une requete du navigateur ; rend le jeton si c'est le retour attendu.
async fn servir(mut flux: tokio::net::TcpStream, hub: &str, etat: &str) -> Option<String> {
    let mut tampon = vec![0u8; 8192];
    let n = tokio::time::timeout(Duration::from_secs(5), flux.read(&mut tampon)).await.ok().and_then(|r| r.ok()).unwrap_or(0);
    let requete = String::from_utf8_lossy(&tampon[..n]).into_owned();
    let cible = requete.lines().next().and_then(|l| l.strip_prefix("GET ")).and_then(|l| l.split(' ').next()).unwrap_or("");
    let u = match url::Url::parse(&format!("http://127.0.0.1{cible}")) {
        Ok(u) if u.path() == "/callback" => u,
        _ => {
            repondre(&mut flux, "404 Not Found", "").await;
            return None;
        }
    };
    let q = |k: &str| u.query_pairs().find(|(c, _)| c == k).map(|(_, v)| v.into_owned());
    let (mut hub_token, code, retour) = (q("hubToken"), q("code"), q("state"));
    // Retour par code (HUB a jour) : le state d'abord, puis l'echange. Un HUB
    // plus ancien renvoie encore le jeton lui-meme, accepte plus bas.
    if let (Some(c), Some(r)) = (&code, &retour) {
        if c.len() == 64 && c.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && meme_etat(r, etat) {
            match claim_code(hub, c).await {
                Ok(t) => hub_token = Some(t),
                Err(_) => {
                    repondre(&mut flux, "400 Bad Request", &page("Connexion refusée", "Vous pouvez fermer cette page et réessayer depuis le launcher.")).await;
                    return None;
                }
            }
        }
    }
    // Le state est la seule protection contre un site tiers qui ferait ouvrir
    // cette adresse : sans lui, n'importe qui pourrait nous glisser un jeton.
    let valide = hub_token.as_deref().is_some_and(|t| !t.is_empty()) && retour.as_deref().is_some_and(|r| meme_etat(r, etat));
    if !valide {
        repondre(&mut flux, "400 Bad Request", &page("Requête invalide", "Vous pouvez fermer cette page et réessayer depuis le launcher.")).await;
        return None;
    }
    repondre(&mut flux, "200 OK", &page("Launcher connecté", "Vous pouvez fermer cette page et retourner sur le launcher.")).await;
    hub_token
}

/// Boucle locale : rend l'adresse a ouvrir, puis attend le retour du navigateur.
pub async fn start_loopback(hub: &str) -> Result<Appairage, String> {
    let etat = aleatoire_b64(24);
    // Port 0 : le systeme en attribue un libre, donc rien a reserver ni a ouvrir
    // dans le pare-feu de facon permanente.
    let ecoute = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| e.to_string())?;
    let port = ecoute.local_addr().map_err(|e| e.to_string())?.port();
    // `retour=code` : le HUB renvoie un code a echanger plutot que le jeton.
    let url = format!("{hub}/launcher?state={}&port={port}&retour=code", urlencode(&etat));
    let (tx, rx) = oneshot::channel();
    let annule = Arc::new(Notify::new());
    let (a2, hub) = (annule.clone(), hub.to_string());
    tauri::async_runtime::spawn(async move {
        let fin = tokio::time::sleep(LOOPBACK_TIMEOUT);
        tokio::pin!(fin);
        // Une tache par connexion : un navigateur ouvre volontiers une connexion
        // muette d'avance, qui ne doit retarder ni le vrai retour ni l'annulation.
        let (trouve, mut retours) = tokio::sync::mpsc::channel::<String>(1);
        let etat = Arc::new(etat);
        let resultat = loop {
            let flux = tokio::select! {
                _ = &mut fin => break Err("Délai dépassé".to_string()),
                _ = a2.notified() => break Err("Annulé".to_string()),
                Some(t) = retours.recv() => break Ok(Jetons { hub_token: t }),
                a = ecoute.accept() => match a { Ok((f, _)) => f, Err(_) => continue },
            };
            let (hub, etat, trouve) = (hub.clone(), etat.clone(), trouve.clone());
            tauri::async_runtime::spawn(async move {
                if let Some(t) = servir(flux, &hub, &etat).await {
                    let _ = trouve.send(t).await;
                }
            });
        };
        let _ = tx.send(resultat);
    });
    Ok(Appairage { url: Some(url), code: None, resultat: rx, annule })
}

fn urlencode(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string()
}

/// « 2026-12-19T22:13:14.322Z » en millisecondes depuis 1970.
fn iso_ms(s: &str) -> Option<i64> {
    let (d, h) = s.split_once('T')?;
    let mut dp = d.split('-').map(|x| x.parse::<i64>().ok());
    let (a, m, j) = (dp.next()??, dp.next()??, dp.next()??);
    let h = h.trim_end_matches('Z');
    let (hms, ms) = h.split_once('.').unwrap_or((h, "0"));
    let mut hp = hms.split(':').map(|x| x.parse::<i64>().ok());
    let (hh, mm, ss) = (hp.next()??, hp.next()??, hp.next()??);
    let ms: i64 = format!("{ms:0<3}")[..3].parse().ok()?;
    // Date civile vers jours depuis 1970 (algorithme de Howard Hinnant).
    let a = if m <= 2 { a - 1 } else { a };
    let ere = a.div_euclid(400);
    let aje = a.rem_euclid(400);
    let mp = (m + 9) % 12;
    let jda = (153 * mp + 2) / 5 + j - 1;
    let jde = aje * 365 + aje / 4 - aje / 100 + jda;
    let jours = ere * 146_097 + jde - 719_468;
    Some(((jours * 24 + hh) * 60 + mm) * 60_000 + ss * 1000 + ms)
}

/// Repli par code. Le `pollSecret` ne quitte jamais le launcher : c'est lui qui
/// autorise la recuperation du jeton, une seule fois.
pub async fn start_code(hub: &str, client_token: &str, version: &str, platform: &str) -> Result<Appairage, String> {
    let res = net::client()
        .post(format!("{hub}/api/launcher/pair"))
        // Version et systeme sont montres au joueur avant qu'il valide le code.
        .json(&json!({ "clientToken": client_token, "launcherVersion": version, "platform": platform }))
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| net::texte_reqwest(&e))?;
    if !res.status().is_success() {
        return Err(format!("Le site a refusé la demande (HTTP {})", res.status().as_u16()));
    }
    let p: Value = res.json().await.map_err(|e| net::texte_reqwest(&e))?;
    let secret = p["pollSecret"].as_str().unwrap_or("").to_string();
    let limite = p["expiresAt"].as_str().and_then(iso_ms).unwrap_or(crate::mojang::now_ms() as i64 + 15 * 60_000);
    let pas = Duration::from_millis((p["interval"].as_f64().filter(|i| *i != 0.0).unwrap_or(3.0) * 1000.0) as u64);
    let (tx, rx) = oneshot::channel();
    let annule = Arc::new(Notify::new());
    let (a2, hub) = (annule.clone(), hub.to_string());
    tauri::async_runtime::spawn(async move {
        let resultat = loop {
            tokio::select! {
                _ = tokio::time::sleep(pas) => {}
                _ = a2.notified() => break Err("Annulé".to_string()),
            }
            if crate::mojang::now_ms() as i64 > limite {
                break Err("Le code a expiré".into());
            }
            let poll: Value = match net::client().post(format!("{hub}/api/launcher/claim")).json(&json!({ "pollSecret": secret })).timeout(Duration::from_secs(30)).send().await {
                Ok(r) => r.json().await.unwrap_or_else(|_| json!({ "status": "pending" })),
                Err(_) => json!({ "status": "pending" }),
            };
            match poll["status"].as_str() {
                Some("ok") => break Ok(Jetons { hub_token: poll["hubToken"].as_str().unwrap_or("").to_string() }),
                Some("no_username") => break Err("Choisissez un pseudo sur le site, puis réessayez".into()),
                Some("expired") => break Err("Le code a expiré".into()),
                Some("used") => break Err("Ce code a déjà servi".into()),
                Some("unknown") => break Err("Demande introuvable".into()),
                _ => {}
            }
        };
        let _ = tx.send(resultat);
    });
    Ok(Appairage { url: None, code: Some((p["code"].as_str().unwrap_or("").to_string(), p["verificationUrl"].as_str().unwrap_or("").to_string())), resultat: rx, annule })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_et_etat() {
        assert_eq!(iso_ms("2026-12-19T22:13:14.322Z"), Some(1_797_718_394_322));
        assert_eq!(iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert!(meme_etat("abc", "abc") && !meme_etat("abc", "abd") && !meme_etat("abc", "ab"));
    }

    #[test]
    fn boucle_locale() {
        tauri::async_runtime::block_on(async {
            let a = start_loopback("http://hub.invalide").await.unwrap();
            let url = url::Url::parse(a.url.as_ref().unwrap()).unwrap();
            let q = |k: &str| url.query_pairs().find(|(c, _)| c == k).map(|(_, v)| v.into_owned()).unwrap();
            let (port, etat) = (q("port"), q("state"));
            async fn appel(port: &str, chemin: String) -> String {
                let mut s = tokio::net::TcpStream::connect(format!("127.0.0.1:{port}")).await.unwrap();
                s.write_all(format!("GET {chemin} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
                let mut r = String::new();
                s.read_to_string(&mut r).await.unwrap();
                r.lines().next().unwrap().to_string()
            }
            // Connexion muette laissee ouverte : elle ne retarde pas les suivantes.
            let _muette = tokio::net::TcpStream::connect(format!("127.0.0.1:{port}")).await.unwrap();
            let debut = std::time::Instant::now();
            // Mauvais state, ou chemin inconnu : refuses, l'attente continue.
            assert!(appel(&port, "/callback?hubToken=T&state=faux".into()).await.contains("400"));
            assert!(appel(&port, "/autre".into()).await.contains("404"));
            assert!(appel(&port, format!("/callback?state={etat}")).await.contains("400"));
            assert!(appel(&port, format!("/callback?hubToken=JETON&state={etat}")).await.contains("200"));
            assert_eq!(a.resultat.await.unwrap().unwrap().hub_token, "JETON");
            assert!(debut.elapsed() < Duration::from_secs(3));
        });
    }
}
