//! Portage de `src/core/fabric.js` : profil de lancement et bibliotheques du loader.
//!
//! Depuis Minecraft 26.1 le jeu n'est plus obfusque : l'artefact intermediary
//! existe toujours mais ne contient plus rien, et le profil ne le liste plus.
//! C'est le cas normal, jamais un critere de compatibilite.

use crate::mojang::Travail;
use crate::net::{self, Attendu, Erreur, Options};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const META: &str = "https://meta.fabricmc.net/v2";

fn enc(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string()
}

/// Profil de lancement Fabric : main class KnotClient + bibliotheques du loader.
pub async fn profile(mc: &str, loader: &str) -> Result<Value, Erreur> {
    net::get_json(&format!("{META}/versions/loader/{}/{}/profile/json", enc(mc), enc(loader))).await.map_err(Erreur::new)
}

pub async fn latest_loader() -> Result<String, Erreur> {
    let list = net::get_json(&format!("{META}/versions/loader")).await.map_err(Erreur::new)?;
    let l = list.as_array().cloned().unwrap_or_default();
    let choisi = l.iter().find(|x| x["stable"] == true).or(l.first());
    Ok(choisi.and_then(|x| x["version"].as_str()).unwrap_or_default().to_string())
}

/// net.fabricmc:fabric-loader:0.19.5 -> net/fabricmc/fabric-loader/0.19.5/fabric-loader-0.19.5.jar
pub fn maven_path(name: &str) -> String {
    let p: Vec<&str> = name.split(':').collect();
    let (group, artifact, version) = (p.first().copied().unwrap_or(""), p.get(1).copied().unwrap_or(""), p.get(2).copied().unwrap_or(""));
    let file = match p.get(3) {
        Some(c) => format!("{artifact}-{version}-{c}.jar"),
        None => format!("{artifact}-{version}.jar"),
    };
    format!("{}/{artifact}/{version}/{file}", group.replace('.', "/"))
}

async fn fetch_sha1(url: &str) -> Option<String> {
    let res = net::client().get(format!("{url}.sha1")).timeout(std::time::Duration::from_secs(60)).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    res.text().await.ok()?.split_whitespace().next().map(String::from).filter(|s| !s.is_empty())
}

/// Les bibliotheques Fabric n'ont pas de bloc downloads : URL derivee du maven
/// et .sha1 publie a cote, sinon un jar corrompu passerait inapercu.
pub async fn download_loader_libraries(fabric_profile: &Value, libs_dir: &Path, t: &Travail) -> Result<Vec<PathBuf>, Erreur> {
    let libs = fabric_profile["libraries"].as_array().cloned().unwrap_or_default();
    // Dans l'ordre d'arrivee, comme `out.push` d'Electron.
    let out = Mutex::new(Vec::new());
    let taches = libs.iter().map(|l| {
        let rel = maven_path(l["name"].as_str().unwrap_or_default());
        let base = l["url"].as_str().unwrap_or("https://maven.fabricmc.net/");
        let base = if base.ends_with('/') { base.to_string() } else { format!("{base}/") };
        let url = format!("{base}{rel}");
        let dest = libs_dir.join(&rel);
        let sha1 = l["sha1"].as_str().map(String::from);
        let track = t.fichier();
        let out = &out;
        async move {
            let sha1 = match sha1 {
                Some(s) => Some(s),
                None => fetch_sha1(&url).await,
            };
            let o = Options { attendu: Attendu { sha1, ..Default::default() }, track, ..Default::default() };
            net::download(&url, &dest, o).await?;
            out.lock().unwrap().push(dest);
            Ok::<(), Erreur>(())
        }
    });
    net::run_all(taches.collect(), t.concurrency, t.compte()).await?;
    Ok(out.into_inner().unwrap())
}

/// Fusion du profil loader et de la version vanilla dont il herite.
pub fn merge(vanilla: &Value, fp: &Value) -> Value {
    let concat = |a: &Value, b: &Value| {
        let mut v = a.as_array().cloned().unwrap_or_default();
        v.extend(b.as_array().cloned().unwrap_or_default());
        Value::Array(v)
    };
    json!({
        "id": fp["id"].as_str().map(String::from).unwrap_or_else(|| format!("{}-fabric", vanilla["id"].as_str().unwrap_or(""))),
        "inheritsFrom": vanilla["id"],
        "mainClass": if fp["mainClass"].is_string() { fp["mainClass"].clone() } else { vanilla["mainClass"].clone() },
        "assetIndex": vanilla["assetIndex"],
        "javaVersion": vanilla["javaVersion"],
        "downloads": vanilla["downloads"],
        "logging": vanilla["logging"],
        "libraries": vanilla["libraries"],
        "loaderLibraries": fp.get("libraries").cloned().unwrap_or(json!([])),
        "arguments": {
            "game": concat(&vanilla["arguments"]["game"], &fp["arguments"]["game"]),
            "jvm": concat(&vanilla["arguments"]["jvm"], &fp["arguments"]["jvm"]),
        },
    })
}
