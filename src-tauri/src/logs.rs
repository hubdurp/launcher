//! Portage de `src/core/logs.js` : journaux consultables depuis le launcher et
//! leur partage par un lien. Le texte passe par le masquage des jetons, et le
//! nom du compte Windows est retire des chemins.

use crate::net::{self, client};
use crate::paths::Chemins;
use crate::redact::redact;
use regex::Regex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

/// Ce que l'interface affiche : la fin du fichier suffit, et reste fluide.
const VUE_OCTETS: u64 = 400 * 1024;
/// Limites du HUB : 10 Mio et 25 000 lignes. On garde la fin, la ou est l'erreur.
const PARTAGE_OCTETS: u64 = 9 * 1024 * 1024;
const PARTAGE_LIGNES: usize = 24000;

pub fn clean(texte: &str) -> String {
    let user = std::env::var("USERNAME").or_else(|_| std::env::var("USER")).unwrap_or_default();
    let mut out = redact(texte);
    if user.chars().count() > 1 {
        out = out.replace(&format!("\\{user}\\"), "\\[vous]\\").replace(&format!("/{user}/"), "/[vous]/");
    }
    out
}

fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    crate::state::mtime_ms(m)
}

fn plus_recent(dir: &Path, test: impl Fn(&str) -> bool) -> Option<(PathBuf, f64, u64)> {
    let mut meilleur: Option<(PathBuf, f64, u64)> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let nom = e.file_name().to_string_lossy().into_owned();
        if !test(&nom) {
            continue;
        }
        let Ok(m) = e.metadata() else { continue };
        if m.is_file() && meilleur.as_ref().is_none_or(|b| mtime_ms(&m) > b.1) {
            meilleur = Some((e.path(), mtime_ms(&m), m.len()));
        }
    }
    meilleur
}

/// Journaux disponibles pour un serveur.
pub fn list(p: &Chemins) -> Vec<Value> {
    let mut out = vec![];
    let ajoute = |out: &mut Vec<Value>, key: &str, label: &str, f: PathBuf| {
        if let Ok(m) = std::fs::metadata(&f) {
            if m.is_file() && m.len() > 0 {
                out.push(json!({ "key": key, "label": label, "file": f.to_string_lossy(), "mtime": mtime_ms(&m), "size": m.len() }));
            }
        }
    };
    ajoute(&mut out, "jeu", "Jeu", p.instance.join("logs").join("latest.log"));
    // Rapport de Minecraft, ou a defaut celui que le launcher a garde.
    let re = Regex::new(r"^crash-\d+\.txt$").unwrap();
    let crash = plus_recent(&p.instance.join("crash-reports"), |n| n.ends_with(".txt")).or_else(|| plus_recent(&p.logs, |n| re.is_match(n)));
    if let Some((f, mtime, size)) = crash {
        out.push(json!({ "key": "plantage", "label": "Dernier plantage", "file": f.to_string_lossy(), "mtime": mtime, "size": size }));
    }
    ajoute(&mut out, "launcher", "Launcher", p.logs.join(crate::journal::NOM));
    out
}

/// Fin d'un fichier, sans le charger en entier.
pub async fn tail(f: &Path, max: u64) -> std::io::Result<(String, bool)> {
    let mut h = tokio::fs::File::open(f).await?;
    let taille = h.metadata().await?.len();
    let debut = taille.saturating_sub(max);
    h.seek(std::io::SeekFrom::Start(debut)).await?;
    let mut buf = vec![];
    h.read_to_end(&mut buf).await?;
    let mut texte = String::from_utf8_lossy(&buf).into_owned();
    // Coupe en debut de ligne : pas de ligne tronquee ni de caractere casse.
    if debut > 0 {
        texte = texte[texte.find('\n').map(|i| i + 1).unwrap_or(0)..].to_string();
    }
    Ok((texte, debut > 0))
}

pub async fn read(f: &Path) -> Result<Value, String> {
    let (texte, tronque) = tail(f, VUE_OCTETS).await.map_err(|e| net::texte_io(&e))?;
    let taille = std::fs::metadata(f).map(|m| m.len()).unwrap_or(0);
    Ok(json!({ "text": clean(&texte), "truncated": tronque, "size": taille }))
}

pub struct Acces {
    pub hub_url: String,
    pub token: String,
}

const HUB_MUET: &str = "Le HUB ne répond pas : vérifiez votre connexion";

/// Publie le journal sur le HUB, au nom du joueur connecte, et rend l'adresse
/// de sa page. Le HUB le garde trente jours ; le joueur peut le retirer avant.
pub async fn share(f: &Path, a: &Acces, kind: &str, instance: &str, launcher_version: &str) -> Result<(String, String), String> {
    let (texte, _) = tail(f, PARTAGE_OCTETS).await.map_err(|e| net::texte_io(&e))?;
    let propre = clean(&texte);
    let lignes: Vec<&str> = propre.split('\n').collect();
    let contenu = lignes[lignes.len().saturating_sub(PARTAGE_LIGNES)..].join("\n");
    if contenu.trim().is_empty() {
        return Err("Ce journal est vide".into());
    }
    let res = client()
        .post(format!("{}/api/launcher/logs", a.hub_url))
        .bearer_auth(&a.token)
        .timeout(Duration::from_secs(60))
        .json(&json!({ "content": contenu, "kind": kind, "instance": instance, "launcherVersion": launcher_version }))
        .send()
        .await
        .map_err(|_| HUB_MUET.to_string())?;
    let statut = res.status();
    let json: Option<Value> = res.json().await.ok();
    if statut.as_u16() == 401 {
        return Err("Votre session a expiré : reconnectez-vous pour partager un journal".into());
    }
    // Seule une page du HUB s'ouvre dans le navigateur, quoi que dise la reponse.
    let base = format!("{}/journal/", a.hub_url.trim_end_matches('/'));
    let id_ok = Regex::new(r"^[A-Za-z0-9_-]{11}$").unwrap();
    let url = json.as_ref().and_then(|j| j["url"].as_str()).filter(|u| u.starts_with(&base));
    let id = json.as_ref().and_then(|j| j["id"].as_str()).filter(|i| id_ok.is_match(i));
    match (statut.is_success(), url, id) {
        (true, Some(u), Some(i)) => Ok((u.to_string(), i.to_string())),
        _ => Err(match json.as_ref().and_then(|j| j["error"].as_str()).filter(|e| !e.is_empty()) {
            Some(e) => format!("Partage refusé : {e}"),
            None => format!("Le HUB a refusé le journal (HTTP {})", statut.as_u16()),
        }),
    }
}

/// Retire un journal partage par ce joueur.
pub async fn unshare(id: &str, a: &Acces) -> Result<(), String> {
    if !Regex::new(r"^[A-Za-z0-9_-]{11}$").unwrap().is_match(id) {
        return Err("Lien inconnu".into());
    }
    let res = client()
        .delete(format!("{}/api/launcher/logs/{id}", a.hub_url))
        .bearer_auth(&a.token)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| HUB_MUET.to_string())?;
    // Deja retire ou expire : le resultat est le meme pour le joueur.
    if !res.status().is_success() && res.status().as_u16() != 404 {
        return Err(format!("Le HUB n'a pas retiré le journal (HTTP {})", res.status().as_u16()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fin_de_fichier_et_nom_masque() {
        let d = std::env::temp_dir().join(format!("launcher-tauri-essai-logs-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("x.log");
        let lignes: Vec<String> = (0..2000).map(|i| format!("ligne {i} --accessToken secret{i}")).collect();
        std::fs::write(&f, lignes.join("\n")).unwrap();
        let (t, coupe) = tail(&f, 1000).await.unwrap();
        assert!(coupe && t.starts_with("ligne ") && t.ends_with("secret1999"), "{t}");
        assert!(!clean(&t).contains("secret19"));
        let user = std::env::var("USERNAME").unwrap_or_default();
        if user.len() > 1 {
            assert_eq!(clean(&format!("C:\\Users\\{user}\\x")), "C:\\Users\\[vous]\\x");
        }
    }
}
