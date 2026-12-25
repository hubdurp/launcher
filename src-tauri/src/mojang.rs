//! Portage de `src/core/mojang.js` : Minecraft, ses bibliotheques, ses ressources et Java,
//! depuis les metadonnees officielles de Mojang (empreintes fournies).

use crate::net::{self, Attendu, Erreur, Options, Verif};
use crate::paths::Chemins;
use crate::progress::Suivi;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const VERSION_MANIFEST: &str = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const JAVA_MANIFEST: &str = "https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json";
const RESOURCES: &str = "https://resources.download.minecraft.net";

/// Ce que chaque couche recoit : parallelisme, suivi et mode reparation.
#[derive(Clone)]
pub struct Travail {
    pub concurrency: usize,
    pub suivi: Option<Suivi>,
    pub full: bool,
}

impl Travail {
    pub fn fichier(&self) -> Option<crate::progress::FichierSuivi> {
        self.suivi.as_ref().map(Suivi::file)
    }
    pub fn compte(&self) -> impl FnMut(usize, usize) + '_ {
        move |d, t| {
            if let Some(s) = &self.suivi {
                s.count(d, t);
            }
        }
    }
    fn verif(&self) -> Verif {
        if self.full { Verif::Hash } else { Verif::Taille }
    }
}

fn s(v: &Value) -> Option<String> {
    v.as_str().map(String::from)
}

pub async fn version_json(id: &str) -> Result<Value, Erreur> {
    let manifest = net::get_json(VERSION_MANIFEST).await.map_err(Erreur::new)?;
    let entry = manifest["versions"].as_array().and_then(|l| l.iter().find(|v| v["id"] == id)).cloned();
    let Some(entry) = entry else { return Err(Erreur::new(format!("Version Minecraft inconnue : {id}"))) };
    net::get_json(entry["url"].as_str().unwrap_or_default()).await.map_err(Erreur::new)
}

/// Bibliotheques retenues pour cet OS. Les jars natives-<os> restent des
/// bibliotheques ordinaires depuis 1.19 : LWJGL extrait lui-meme ses binaires.
pub fn usable_libraries(version: &Value) -> Vec<Value> {
    let vide = serde_json::Map::new();
    version["libraries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|l| crate::rules::allowed(l.get("rules"), &vide) && l["downloads"]["artifact"].is_object())
        .cloned()
        .collect()
}

pub async fn download_client(version: &Value, dir: &Path, t: &Travail) -> Result<PathBuf, Erreur> {
    let jar = dir.join(format!("{}.jar", version["id"].as_str().unwrap_or("")));
    let c = &version["downloads"]["client"];
    let o = Options { attendu: Attendu { sha1: s(&c["sha1"]), size: c["size"].as_u64(), ..Default::default() }, track: t.fichier(), ..Default::default() };
    net::download(c["url"].as_str().unwrap_or_default(), &jar, o).await?;
    Ok(jar)
}

pub async fn download_libraries(version: &Value, libs_dir: &Path, t: &Travail) -> Result<Vec<PathBuf>, Erreur> {
    let libs = usable_libraries(version);
    let taches = libs.iter().map(|l| {
        let a = &l["downloads"]["artifact"];
        let dest = libs_dir.join(a["path"].as_str().unwrap_or_default());
        let o = Options {
            attendu: Attendu { sha1: s(&a["sha1"]), size: a["size"].as_u64(), verify: t.verif(), ..Default::default() },
            track: t.fichier(),
            ..Default::default()
        };
        let url = a["url"].as_str().unwrap_or_default().to_string();
        async move { net::download(&url, &dest, o).await }
    });
    net::run_all(taches.collect(), t.concurrency, t.compte()).await?;
    Ok(libs.iter().map(|l| libs_dir.join(l["downloads"]["artifact"]["path"].as_str().unwrap_or_default())).collect())
}

/// Ressources du jeu, adressees par empreinte : objects/<2 premiers caracteres>/<hash>.
///
/// Nombreuses (5 000 fichiers, 460 Mo) et immuables pour un index donne. Trois
/// niveaux : index deja verifie et rien de disparu, on passe ; sinon existence
/// et taille ; `full` (bouton Reparer) rehashe tout.
pub async fn download_assets(version: &Value, p: &Chemins, t: &Travail) -> Result<String, Erreur> {
    let idx = &version["assetIndex"];
    let id = idx["id"].as_str().unwrap_or_default().to_string();
    let index_file = p.asset_indexes.join(format!("{id}.json"));
    let o = Options { attendu: Attendu { sha1: s(&idx["sha1"]), size: idx["size"].as_u64(), ..Default::default() }, ..Default::default() };
    net::download(idx["url"].as_str().unwrap_or_default(), &index_file, o).await?;
    let index: Value = serde_json::from_slice(&tokio::fs::read(&index_file).await?).map_err(|e| Erreur::new(e.to_string()))?;
    let objects: Vec<(String, u64)> = index["objects"]
        .as_object()
        .map(|m| m.values().filter_map(|o| Some((o["hash"].as_str()?.to_string(), o["size"].as_u64()?))).collect())
        .unwrap_or_default();
    let stamp = p.assets.join(".verified.json");

    if !t.full && already_complete(&stamp, &id, &objects, p).await {
        if let Some(s) = &t.suivi {
            s.count(objects.len(), objects.len());
        }
        return Ok(id);
    }

    let taches = objects.iter().map(|(hash, size)| {
        let rel = format!("{}/{}", &hash[..2.min(hash.len())], hash);
        let url = format!("{RESOURCES}/{rel}");
        let dest = p.asset_objects.join(&hash[..2.min(hash.len())]).join(hash);
        let o = Options { attendu: Attendu { sha1: Some(hash.clone()), size: Some(*size), verify: t.verif(), ..Default::default() }, track: t.fichier(), ..Default::default() };
        async move { net::download(&url, &dest, o).await }
    });
    net::run_all(taches.collect(), t.concurrency, t.compte()).await?;

    // Les autres index restent notes : le dossier sert a plusieurs versions du jeu.
    let mut prev: serde_json::Map<String, Value> = tokio::fs::read(&stamp).await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.as_object().cloned()).unwrap_or_default();
    prev.insert(id.clone(), serde_json::json!({ "count": objects.len(), "at": now_ms() }));
    tokio::fs::write(&stamp, serde_json::to_vec(&Value::Object(prev)).unwrap()).await?;
    Ok(id)
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// L'index a-t-il deja ete verifie en entier, et rien n'a-t-il disparu depuis ?
/// Chaque fichier attendu est cherche par son nom, avec sa taille : un simple
/// comptage du dossier se laissait combler par des .part ou un autre index.
async fn already_complete(stamp: &Path, index_id: &str, objects: &[(String, u64)], p: &Chemins) -> bool {
    let Some(mark) = tokio::fs::read(stamp).await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return false };
    if mark[index_id]["count"].as_u64() != Some(objects.len() as u64) {
        return false;
    }
    let complet = Arc::new(AtomicBool::new(true));
    let taches = objects.iter().map(|(hash, size)| {
        let f = p.asset_objects.join(&hash[..2.min(hash.len())]).join(hash);
        let size = *size;
        let complet = complet.clone();
        async move {
            if !complet.load(Ordering::Relaxed) {
                return Ok(());
            }
            match tokio::fs::metadata(&f).await {
                Ok(m) if m.is_file() && m.len() == size => {}
                _ => complet.store(false, Ordering::Relaxed),
            }
            Ok::<(), Erreur>(())
        }
    });
    let _ = net::run_all(taches.collect(), 32, |_, _| {}).await;
    complet.load(Ordering::Relaxed)
}

fn java_bin(dir: &Path) -> PathBuf {
    let exe = if cfg!(windows) { "javaw.exe" } else { "java" };
    if cfg!(target_os = "macos") {
        dir.join("jre.bundle").join("Contents").join("Home").join("bin").join(exe)
    } else {
        dir.join("bin").join(exe)
    }
}

/// Le JRE vient de Mojang plutot que du systeme : seul moyen d'etre sur que tout
/// le monde tourne sur la version que le jeu attend (26.3 exige Java 25).
pub async fn ensure_java(component: &str, java_root: &Path, t: &Travail) -> Result<PathBuf, Erreur> {
    let platform = crate::rules::java_platform();
    let all = net::get_json(JAVA_MANIFEST).await.map_err(Erreur::new)?;
    let entry = &all[platform][component][0];
    if !entry.is_object() {
        return Err(Erreur::new(format!("Aucun runtime {component} pour {platform}")));
    }
    let dir = java_root.join(component);
    let files = net::get_json(entry["manifest"]["url"].as_str().unwrap_or_default()).await.map_err(Erreur::new)?["files"].clone();
    let files = files.as_object().cloned().unwrap_or_default();

    let taches = files.into_iter().map(|(rel, f)| {
        let dest = dir.join(&rel);
        let o = Options {
            attendu: Attendu { sha1: s(&f["downloads"]["raw"]["sha1"]), size: f["downloads"]["raw"]["size"].as_u64(), verify: t.verif(), ..Default::default() },
            track: t.fichier(),
            ..Default::default()
        };
        async move {
            match f["type"].as_str() {
                Some("directory") => {
                    tokio::fs::create_dir_all(&dest).await?;
                }
                Some("link") => {
                    // Liens du runtime macOS ou Linux : sous Windows, un echec est sans consequence.
                    if let Some(p) = dest.parent() {
                        tokio::fs::create_dir_all(p).await?;
                    }
                    #[cfg(unix)]
                    let _ = tokio::fs::symlink(f["target"].as_str().unwrap_or_default(), &dest).await;
                }
                _ => {
                    net::download(f["downloads"]["raw"]["url"].as_str().unwrap_or_default(), &dest, o).await?;
                    #[cfg(unix)]
                    if f["executable"] == true {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = tokio::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755)).await;
                    }
                }
            }
            Ok::<(), Erreur>(())
        }
    });
    net::run_all(taches.collect(), t.concurrency, t.compte()).await?;
    Ok(java_bin(&dir))
}

/// Taille de Java s'il n'est pas encore la, 0 sinon. Sert a annoncer le poids d'une installation.
pub async fn java_missing_bytes(component: &str, java_root: &Path) -> Result<u64, Erreur> {
    if net::exists(&java_bin(&java_root.join(component))).await {
        return Ok(0);
    }
    let all = net::get_json(JAVA_MANIFEST).await.map_err(Erreur::new)?;
    let entry = &all[crate::rules::java_platform()][component][0];
    if !entry.is_object() {
        return Ok(0);
    }
    let files = net::get_json(entry["manifest"]["url"].as_str().unwrap_or_default()).await.map_err(Erreur::new)?;
    Ok(files["files"].as_object().map(|m| m.values().map(|f| f["downloads"]["raw"]["size"].as_u64().unwrap_or(0)).sum()).unwrap_or(0))
}
