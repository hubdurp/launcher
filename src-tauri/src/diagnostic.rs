//! Portage de `src/core/diagnostic.js` : diagnostic du poste, pour le joueur
//! bloque et pour celui qui l'aide. Chaque verification est independante,
//! bornee dans le temps, et rend un verdict : `ok`, `warn` ou `ko`. Aucune ne
//! modifie quoi que ce soit.

use crate::net::client;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const DELAI: Duration = Duration::from_secs(8);

fn item(section: &str, label: &str, status: &str, detail: impl Into<String>) -> Value {
    json!({ "section": section, "label": label, "status": status, "detail": detail.into() })
}

/// `why` : la cause, en une phrase comprehensible.
fn pourquoi(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return "pas de réponse en 8 s".into();
    }
    // Toute la chaine des causes : reqwest ne garde le code systeme qu'au fond.
    let mut tout = format!("{e}");
    let mut c: Option<&dyn std::error::Error> = std::error::Error::source(e);
    while let Some(x) = c {
        tout.push_str(&format!(" / {x}"));
        c = x.source();
    }
    let b = tout.to_lowercase();
    if b.contains("dns error") || b.contains("failed to lookup") || b.contains("no such host") || b.contains("11001") {
        "adresse introuvable (DNS)".into()
    } else if b.contains("refused") || b.contains("10061") {
        "connexion refusée".into()
    } else if b.contains("reset") || b.contains("10054") {
        "connexion coupée".into()
    } else if b.contains("certificate") || b.contains("cert_") || b.contains("invalid peer") {
        "certificat refusé (antivirus ou proxy qui inspecte le trafic ?)".into()
    } else {
        tout
    }
}

struct Sonde {
    entetes: Vec<(&'static str, String)>,
    head: bool,
    sans_redirection: bool,
}

async fn probe(url: &str, s: &Sonde) -> Result<(reqwest::Response, u128), reqwest::Error> {
    let debut = Instant::now();
    let c = if s.sans_redirection {
        reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).http1_only().build()?
    } else {
        client().clone()
    };
    let mut r = if s.head { c.head(url) } else { c.get(url) };
    for (k, v) in &s.entetes {
        r = r.header(*k, v);
    }
    let res = r.timeout(DELAI).send().await?;
    Ok((res, debut.elapsed().as_millis()))
}

/// Un service joignable, avec son temps de reponse.
async fn service(section: &str, label: &str, url: &str, head: bool, sans_redirection: bool) -> Value {
    match probe(url, &Sonde { entetes: vec![], head, sans_redirection }).await {
        Ok((res, ms)) => {
            if res.status().as_u16() >= 500 {
                return item(section, label, "ko", format!("répond en erreur (HTTP {})", res.status().as_u16()));
            }
            item(section, label, if ms > 3000 { "warn" } else { "ok" }, format!("{ms} ms{}", if ms > 3000 { ", lent" } else { "" }))
        }
        Err(e) => item(section, label, "ko", pourquoi(&e)),
    }
}

async fn internet() -> Value {
    match tokio::net::lookup_host(("hubdurp.fr", 0)).await {
        Ok(_) => item("Réseau", "Connexion internet", "ok", "résolution DNS correcte"),
        Err(_) => item("Réseau", "Connexion internet", "ko", "adresse introuvable (DNS)"),
    }
}

/// `Date: Sun, 06 Nov 1994 08:49:37 GMT` en millisecondes depuis 1970.
fn date_http(s: &str) -> Option<i64> {
    let p: Vec<&str> = s.split_whitespace().collect();
    if p.len() < 5 {
        return None;
    }
    let jour: i64 = p[1].parse().ok()?;
    let mois = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].iter().position(|m| *m == p[2])? as i64 + 1;
    let an: i64 = p[3].parse().ok()?;
    let h: Vec<i64> = p[4].split(':').filter_map(|x| x.parse().ok()).collect();
    if h.len() != 3 {
        return None;
    }
    let a = an - i64::from(mois <= 2);
    let ere = a.div_euclid(400);
    let yoe = a.rem_euclid(400);
    let doy = (153 * (if mois > 2 { mois - 3 } else { mois + 9 }) + 2) / 5 + jour - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let jours = ere * 146_097 + doe - 719_468;
    Some(((jours * 86400) + h[0] * 3600 + h[1] * 60 + h[2]) * 1000)
}

/// Le hub, avec le jeton du launcher : dit aussi si la session est encore reconnue.
async fn hub(hub_url: &str, token: Option<&str>) -> Vec<Value> {
    let Some(token) = token else { return vec![item("Comptes", "Session du HUB", "ko", "aucune : reconnectez votre compte Discord")] };
    let s = Sonde { entetes: vec![("Authorization", format!("Bearer {token}"))], head: false, sans_redirection: false };
    match probe(&format!("{hub_url}/api/launcher/instances"), &s).await {
        Err(e) => vec![item("Réseau", "Site du HUB", "ko", pourquoi(&e))],
        Ok((res, ms)) => {
            let mut out = vec![];
            let date = res.headers().get("date").and_then(|d| d.to_str().ok()).and_then(date_http);
            let code = res.status().as_u16();
            if code == 401 {
                out.push(item("Comptes", "Session du HUB", "ko", "refusée : reconnectez votre compte Discord"));
            } else if res.status().is_success() {
                let n = res.json::<Value>().await.ok().and_then(|j| j["instances"].as_array().map(|a| a.len())).unwrap_or(0);
                out.push(item("Comptes", "Session du HUB", "ok", format!("{n} serveur{} ouvert{}", if n > 1 { "s" } else { "" }, if n > 1 { "s" } else { "" })));
            } else {
                out.push(item("Comptes", "Session du HUB", "warn", format!("HTTP {code}")));
            }
            out.push(item("Réseau", "Site du HUB", if ms > 3000 { "warn" } else { "ok" }, format!("{ms} ms")));
            // Une horloge decalee fait refuser les jetons signes : a verifier ici,
            // avec l'heure du serveur qu'on vient d'interroger.
            if let Some(serveur) = date {
                let maintenant = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as i64;
                let ecart = ((maintenant - serveur).abs() as f64 / 1000.0).round() as i64;
                out.push(if ecart > 300 {
                    item("Système", "Heure du PC", "ko", format!("décalée de {} min : activez la mise à l'heure automatique de Windows", (ecart as f64 / 60.0).round() as i64))
                } else {
                    item("Système", "Heure du PC", "ok", "à l’heure")
                });
            }
            out
        }
    }
}

fn disque(dir: &Path) -> Value {
    let _ = std::fs::create_dir_all(dir);
    match crate::commandes::espace_libre(dir) {
        None => item("Système", "Espace disque", "warn", "erreur inconnue"),
        Some(o) => {
            let go = o as f64 / 1024f64.powi(3);
            let detail = format!("{go:.1} Go libres");
            if go < 2.0 {
                item("Système", "Espace disque", "ko", format!("{detail} : trop peu pour installer un serveur"))
            } else if go < 5.0 {
                item("Système", "Espace disque", "warn", format!("{detail} : un gros modpack pourrait ne pas tenir"))
            } else {
                item("Système", "Espace disque", "ok", detail)
            }
        }
    }
}

/// Ecrire, renommer, supprimer : ce qu'un antivirus trop zele empeche.
fn ecriture(dir: &Path) -> Value {
    let a = dir.join(format!(".diagnostic-{}.tmp", std::process::id()));
    let b = PathBuf::from(format!("{}.2", a.display()));
    let r = std::fs::write(&a, "diagnostic").and_then(|_| std::fs::rename(&a, &b)).and_then(|_| std::fs::remove_file(&b));
    match r {
        Ok(()) => item("Système", "Droits sur le dossier du jeu", "ok", dir.to_string_lossy()),
        Err(e) => {
            let _ = std::fs::remove_file(&a);
            item("Système", "Droits sur le dossier du jeu", "ko", format!("{} : antivirus ou dossier protégé", crate::net::texte_io(&e)))
        }
    }
}

fn memoire(alloue_go: f64) -> Value {
    let total = crate::etat::ram_totale_exacte();
    let detail = format!("{} Go alloués sur {} Go", crate::magasin::arrondi(alloue_go), crate::magasin::arrondi(total));
    if alloue_go > total - 2.0 {
        item("Système", "Mémoire", "ko", format!("{detail} : trop, Windows n’aura plus assez"))
    } else if total < 8.0 {
        item("Système", "Mémoire", "warn", format!("{detail} : un PC de moins de 8 Go sera juste pour un modpack"))
    } else {
        item("Système", "Mémoire", "ok", detail)
    }
}

/// Java installe par le launcher : present, et surtout executable (antivirus).
async fn java(bin: &Path) -> Value {
    if std::fs::metadata(bin).is_err() {
        return item("Jeu", "Java", "warn", "pas encore installé : il le sera au premier lancement");
    }
    let mut c = tokio::process::Command::new(bin);
    c.arg("-version").stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    c.creation_flags(0x0800_0000); // windowsHide
    let lance = c.spawn();
    let mut enfant = match lance {
        Ok(e) => e,
        Err(e) => return item("Jeu", "Java", "ko", format!("ne démarre pas ({})", crate::net::texte_io(&e))),
    };
    let sortie = enfant.stderr.take();
    let attente = async {
        use tokio::io::AsyncReadExt;
        let mut texte = String::new();
        if let Some(mut s) = sortie {
            let _ = s.read_to_string(&mut texte).await;
        }
        let st = enfant.wait().await;
        (texte, st)
    };
    match tokio::time::timeout(DELAI, attente).await {
        Err(_) => item("Jeu", "Java", "ko", "ne répond pas : bloqué par l’antivirus ?"),
        Ok((texte, Ok(st))) if st.success() => {
            let v = regex::Regex::new(r#"version "([^"]+)""#).unwrap().captures(&texte).map(|c| c[1].to_string());
            item("Jeu", "Java", "ok", format!("version {}", v.unwrap_or_else(|| "inconnue".into())))
        }
        Ok((_, Ok(st))) => item("Jeu", "Java", "ko", format!("quitte en erreur (code {})", st.code().map(|c| c.to_string()).unwrap_or_else(|| "null".into()))),
        Ok((_, Err(e))) => item("Jeu", "Java", "ko", format!("ne démarre pas ({e})")),
    }
}

pub struct Contexte {
    pub hub_url: String,
    pub auth_url: String,
    pub hub_token: Option<String>,
    pub data_dir: PathBuf,
    pub ram_gb: f64,
    pub java_bin: PathBuf,
    pub comptes: Vec<Value>,
}

pub async fn run(c: &Contexte) -> Vec<Value> {
    let d1 = c.data_dir.clone();
    let d2 = c.data_dir.clone();
    let url_auth = format!("{}/", c.auth_url);
    let (internet, hub, auth, ms, mojang, fabric, disque, ecriture, java) = tokio::join!(
        internet(),
        hub(&c.hub_url, c.hub_token.as_deref()),
        service("Réseau", "Serveur d’authentification", &url_auth, false, false),
        service("Réseau", "Microsoft (comptes premium)", "https://login.live.com/", true, true),
        service("Réseau", "Mojang (fichiers du jeu)", "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json", true, false),
        service("Réseau", "Fabric", "https://meta.fabricmc.net/v2/versions/loader", true, false),
        async move { tokio::task::spawn_blocking(move || disque(&d1)).await.unwrap_or(Value::Null) },
        async move { tokio::task::spawn_blocking(move || ecriture(&d2)).await.unwrap_or(Value::Null) },
        java(&c.java_bin),
    );
    let mut out = vec![internet];
    out.extend(hub);
    out.extend([auth, ms, mojang, fabric, disque, ecriture, memoire(c.ram_gb), java]);
    out.extend(c.comptes.clone());
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn dates() {
        assert_eq!(super::date_http("Sun, 06 Nov 1994 08:49:37 GMT"), Some(784_111_777_000));
        assert_eq!(super::date_http("n'importe quoi"), None);
    }
}
