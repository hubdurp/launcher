//! Portage de `src/core/modrinth.js` : mises a jour des mods personnels par Modrinth.
//!
//! Modrinth reconnait un fichier a son sha1 et rend la derniere version
//! compatible (Fabric, meme version de Minecraft) du meme projet. Les
//! telechargements ne viennent que de son CDN.

use crate::net::{self, Algo, Attendu, Erreur, Options};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

const API: &str = "https://api.modrinth.com/v2";

fn user_agent() -> String {
    format!("HubDuRP-Launcher/{} (hubdurp.fr)", env!("CARGO_PKG_VERSION"))
}

fn from_cdn(url: &str) -> bool {
    url::Url::parse(url).ok().and_then(|u| u.host_str().map(|h| h == "cdn.modrinth.com")).unwrap_or(false)
}

/// `files` : (nom, chemin). Rend { nom: { version, name, url, filename, sha1, size } } pour ceux qui ont plus recent.
pub async fn check_updates(files: &[(String, PathBuf)], minecraft: &str) -> Result<Map<String, Value>, String> {
    let mut hashes: HashMap<String, String> = HashMap::new();
    let mut ordre = vec![];
    for (f, p) in files {
        if let Ok(h) = net::file_hash(p, Algo::Sha1).await {
            if !hashes.contains_key(&h) {
                ordre.push(h.clone());
            }
            hashes.insert(h, f.clone());
        }
    }
    if hashes.is_empty() {
        return Ok(Map::new());
    }
    let res = net::client()
        .post(format!("{API}/version_files/update"))
        .header("User-Agent", user_agent())
        .json(&json!({ "hashes": ordre, "algorithm": "sha1", "loaders": ["fabric"], "game_versions": [minecraft] }))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| net::texte_reqwest(&e))?;
    if !res.status().is_success() {
        return Err(format!("Modrinth ne répond pas (HTTP {})", res.status().as_u16()));
    }
    let found: Value = res.json().await.map_err(|e| net::texte_reqwest(&e))?;
    let mut out = Map::new();
    for (sha1, version) in found.as_object().into_iter().flatten() {
        let Some(file) = hashes.get(sha1) else { continue };
        let fl = version["files"].as_array().cloned().unwrap_or_default();
        let Some(primary) = fl.iter().find(|f| f["primary"] == true).or(fl.first()) else { continue };
        let (Some(psha), Some(url)) = (primary["hashes"]["sha1"].as_str(), primary["url"].as_str()) else { continue };
        if !from_cdn(url) || psha == sha1 {
            continue;
        }
        let filename = primary["filename"].as_str().unwrap_or("");
        if !filename.to_lowercase().ends_with(".jar") {
            continue;
        }
        out.insert(file.clone(), json!({
            "version": version["version_number"].as_str().unwrap_or("").chars().take(64).collect::<String>(),
            "name": version["name"].as_str().unwrap_or("").chars().take(120).collect::<String>(),
            "url": url,
            "filename": Path::new(filename).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            "sha1": psha,
            "size": primary["size"].as_u64().unwrap_or(0),
        }));
    }
    Ok(out)
}

/// Telecharge la nouvelle version dans `tmp`, verifiee par son empreinte. Rend son chemin.
pub async fn fetch_update(update: &Value, tmp: &Path) -> Result<PathBuf, Erreur> {
    let url = update["url"].as_str().unwrap_or("");
    if !from_cdn(url) {
        return Err(Erreur::new("Adresse de téléchargement refusée"));
    }
    tokio::fs::create_dir_all(tmp).await?;
    let nom = crate::mods::safe_name(update["filename"].as_str().unwrap_or("")).ok_or_else(|| Erreur::new("Nom de fichier refusé"))?;
    let dest = tmp.join(nom);
    let o = Options {
        attendu: Attendu { sha1: update["sha1"].as_str().map(String::from), ..Default::default() },
        headers: vec![("User-Agent".into(), user_agent())],
        ..Default::default()
    };
    net::download(url, &dest, o).await?;
    Ok(dest)
}
