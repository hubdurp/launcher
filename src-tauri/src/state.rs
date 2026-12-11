//! Portage de `src/core/state.js` : ce qu'on croit savoir des fichiers deja verifies.
//!
//! Le fichier `.launcher-state.json` est partage avec Electron : meme format,
//! memes dates (`mtimeMs` de Node, en millisecondes fractionnaires).

use crate::net::{self, Algo, Erreur};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;

pub const STATE_FILE: &str = ".launcher-state.json";

#[derive(Clone, Debug, PartialEq)]
pub struct Fiche {
    pub size: u64,
    pub mtime: f64,
    pub hash: String,
}

#[derive(Clone, Debug, Default)]
pub struct Etat {
    pub manifest_hash: Option<String>,
    pub files: Map<String, Value>,
}

impl Etat {
    pub fn fiche(&self, rel: &str) -> Option<Fiche> {
        let f = self.files.get(rel)?;
        Some(Fiche { size: f["size"].as_u64()?, mtime: f["mtime"].as_f64()?, hash: f["hash"].as_str()?.to_string() })
    }
    pub fn poser(&mut self, rel: &str, f: &Fiche) {
        self.files.insert(rel.to_string(), json!({ "size": f.size, "mtime": f.mtime, "hash": f.hash }));
    }
}

pub async fn load(game_dir: &Path) -> Etat {
    let Some(v) = tokio::fs::read(game_dir.join(STATE_FILE)).await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
        return Etat::default();
    };
    Etat { manifest_hash: v["manifestHash"].as_str().map(String::from), files: v["files"].as_object().cloned().unwrap_or_default() }
}

pub async fn save(game_dir: &Path, e: &Etat) -> Result<(), Erreur> {
    let v = json!({ "manifestHash": e.manifest_hash, "files": e.files });
    tokio::fs::write(game_dir.join(STATE_FILE), serde_json::to_vec(&v).unwrap()).await?;
    Ok(())
}

/// `JSON.stringify(manifest)` puis sha256 : l'ordre des cles est celui du manifeste recu.
pub fn manifest_hash(manifest: &Map<String, Value>) -> String {
    hex::encode(Sha256::digest(serde_json::to_vec(manifest).unwrap()))
}

/// `stat.mtimeMs` de Node : secondes * 1000 + nanosecondes / 1e6, en flottant.
pub fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1e6)
        .unwrap_or(0.0)
}

pub struct Ecart {
    pub stale: Vec<String>,
    pub state: Etat,
    pub verified: bool,
}

/// Entrees a retelecharger, du moins cher au plus cher : manifeste inchange
/// (on verifie seulement que rien n'a disparu) ; date et taille inchangees
/// depuis le dernier hash (on fait confiance) ; sinon on hashe. `full` force tout.
pub async fn diff(manifest: &Map<String, Value>, game_dir: &Path, state: &Etat, concurrency: usize, full: bool, mut progres: impl FnMut(usize, usize)) -> Result<Ecart, Erreur> {
    let current = manifest_hash(manifest);
    if !full && state.manifest_hash.as_deref() == Some(current.as_str()) {
        let missing = Mutex::new(Vec::new());
        let taches = manifest.keys().map(|rel| {
            let f = game_dir.join(rel);
            let missing = &missing;
            async move {
                if tokio::fs::metadata(&f).await.is_err() {
                    missing.lock().unwrap().push(rel.clone());
                }
                Ok::<(), Erreur>(())
            }
        });
        net::run_all(taches.collect(), concurrency, |_, _| {}).await?;
        return Ok(Ecart { stale: missing.into_inner().unwrap(), state: state.clone(), verified: false });
    }

    let stale = Mutex::new(Vec::new());
    let files = Mutex::new(Etat::default());
    let taches = manifest.iter().map(|(rel, hash)| {
        let file = game_dir.join(rel);
        let hash = hash.as_str().unwrap_or_default().to_string();
        let (stale, files) = (&stale, &files);
        async move {
            let Ok(st) = tokio::fs::metadata(&file).await else {
                stale.lock().unwrap().push(rel.clone());
                return Ok(());
            };
            let mt = mtime_ms(&st);
            if let Some(c) = state.fiche(rel) {
                if !full && c.size == st.len() && c.mtime == mt && c.hash == hash {
                    files.lock().unwrap().poser(rel, &c);
                    return Ok(());
                }
            }
            let actual = net::file_hash(&file, Algo::Sha256).await?;
            if actual != hash {
                stale.lock().unwrap().push(rel.clone());
                return Ok(());
            }
            files.lock().unwrap().poser(rel, &Fiche { size: st.len(), mtime: mt, hash: actual });
            Ok::<(), Erreur>(())
        }
    });
    net::run_all(taches.collect(), concurrency, &mut progres).await?;
    // Fiches rangees dans l'ordre d'arrivee, comme Electron : seul le contenu compte a la relecture.
    let mut state = files.into_inner().unwrap();
    state.manifest_hash = Some(current);
    Ok(Ecart { stale: stale.into_inner().unwrap(), state, verified: true })
}

/// Apres telechargement, enregistre les fichiers recus sans les relire.
pub async fn record(state: &mut Etat, game_dir: &Path, rels: &[String], manifest: &Map<String, Value>) {
    for rel in rels {
        if let Ok(st) = tokio::fs::metadata(game_dir.join(rel)).await {
            let hash = manifest[rel].as_str().unwrap_or_default().to_string();
            state.poser(rel, &Fiche { size: st.len(), mtime: mtime_ms(&st), hash });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Controle croise, en lecture seule : l'etat ecrit par l'autre version
    /// (ESSAI_INSTANCE = dossier de jeu, ESSAI_MANIFESTE = manifest_<id>.json)
    /// doit etre reconnu sans rien rehacher ni retelecharger.
    #[tokio::test]
    #[ignore]
    async fn etat_partage() {
        let dir = std::path::PathBuf::from(std::env::var("ESSAI_INSTANCE").unwrap());
        let brut: Value = serde_json::from_slice(&std::fs::read(std::env::var("ESSAI_MANIFESTE").unwrap()).unwrap()).unwrap();
        let files = brut["files"].as_object().cloned().unwrap();
        let manifest = crate::mods::apply_choices(&files, &brut["mods"], &crate::mods::load_choices(&dir));
        let etat = load(&dir).await;
        assert_eq!(etat.manifest_hash.as_deref(), Some(manifest_hash(&manifest).as_str()), "empreinte du manifeste");
        // Fichiers que le jeu a reecrits depuis (servers.dat, configs) : Electron
        // les rehache aussi. Seul un ecart de precision trahirait le portage.
        let modifie = |rel: &str| {
            let st = std::fs::metadata(dir.join(rel)).unwrap();
            etat.fiche(rel).is_none_or(|f| f.size != st.len() || (f.mtime - mtime_ms(&st)).abs() >= 1.0)
        };
        let e = diff(&manifest, &dir, &etat, 16, false, |_, _| {}).await.unwrap();
        let stale: Vec<_> = e.stale.iter().filter(|r| !modifie(r)).collect();
        assert!(stale.is_empty(), "a retelecharger : {stale:?}");
        let mut ecarts = vec![];
        for (rel, _) in manifest.iter().filter(|(r, _)| !modifie(r)) {
            let st = std::fs::metadata(dir.join(rel)).unwrap();
            if etat.fiche(rel).unwrap().mtime != mtime_ms(&st) {
                ecarts.push(rel.clone());
            }
        }
        println!("{} fichier(s) modifie(s) par le jeu", manifest.keys().filter(|r| modifie(r)).count());
        assert!(ecarts.is_empty(), "dates differentes : {ecarts:#?}");
    }
}
