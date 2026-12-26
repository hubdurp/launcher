//! Portage de `src/core/pack.js` : le contenu du serveur (mods, configs, packs),
//! servi par le HUB derriere le jeton du joueur.
//!
//!   <base>/manifest         { build, files: { "mods/x.jar": "<sha256>" }, mods }
//!   <base>/archive          l'arborescence complete, en zip
//!   <base>/objects/<sha256> chaque fichier, par son empreinte

use crate::mojang::Travail;
use crate::net::{self, Algo, Attendu, Erreur, Options};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

pub struct Distant {
    pub build: Option<i64>,
    pub files: Map<String, Value>,
    pub mods: Value,
    pub vigie: bool,
    pub seed: Vec<String>,
}

fn entetes(req: reqwest::RequestBuilder, headers: &[(String, String)]) -> reqwest::RequestBuilder {
    headers.iter().fold(req, |r, (k, v)| r.header(k, v))
}

pub async fn fetch_manifest(base: &str, dest: &Path, headers: &[(String, String)]) -> Result<Distant, Erreur> {
    let res = entetes(net::client().get(format!("{base}/manifest")), headers)
        .header("Cache-Control", "no-store")
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| Erreur::new(net::texte_reqwest(&e)))?;
    let st = res.status().as_u16();
    if st == 401 {
        return Err(Erreur::new("Session du HUB expirée : reconnecte ton compte Discord"));
    }
    // Le hub repond « introuvable » a qui n'a pas acces, pour ne rien devoiler.
    if st == 404 {
        return Err(Erreur::new("Instance inaccessible : ton accès a peut-être été retiré"));
    }
    if !res.status().is_success() {
        return Err(Erreur::new(format!("Manifeste du pack indisponible (HTTP {st})")));
    }
    let json: Value = res.json().await.map_err(|e| Erreur::new(net::texte_reqwest(&e)))?;
    // Un chemin hors du dossier du jeu ou une empreinte malformee : refus en bloc.
    // Ecrire « ../../Startup/x.cmd » serait executer du code sans meme lancer le jeu.
    let files = json["files"].as_object().cloned().unwrap_or_default();
    static SHA: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[0-9a-f]{64}$").unwrap());
    for (rel, sha) in &files {
        if !chemin_sur(rel) {
            return Err(Erreur::new(format!("Manifeste refusé : chemin invalide ({})", rel.chars().take(80).collect::<String>())));
        }
        if !sha.as_str().is_some_and(|s| SHA.is_match(s)) {
            return Err(Erreur::new("Manifeste refusé : empreinte invalide"));
        }
    }
    if let Some(d) = dest.parent() {
        tokio::fs::create_dir_all(d).await?;
    }
    tokio::fs::write(dest, serde_json::to_vec(&json).unwrap()).await?;
    Ok(Distant {
        build: json["build"].as_i64().filter(|_| json["build"].is_i64() || json["build"].is_u64()),
        files,
        mods: if json["mods"].is_null() { serde_json::json!({ "allowCustom": false, "optional": [] }) } else { json["mods"].clone() },
        // Sans ce champ recopie ici, le lancement durci de la vigie ne s'activait jamais.
        vigie: json["vigie"] == true,
        seed: lire_graines(&json["seed"]),
    })
}

/// Chemin relatif sur : « / » seulement, pas de segment vide, « . » ou « .. »,
/// ni lecteur, ni caractere que Windows interprete, ni nom reserve.
pub fn chemin_sur(rel: &str) -> bool {
    static INTERDIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[<>:"|?*\x00-\x1f]"#).unwrap());
    static RESERVE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$").unwrap());
    if rel.is_empty() || rel.encode_utf16().count() > 400 || rel.contains('\\') || rel.starts_with('/') {
        return false;
    }
    rel.split('/').all(|seg| {
        !seg.is_empty() && seg != "." && seg != ".." && !INTERDIT.is_match(seg) && !RESERVE.is_match(seg) && !seg.ends_with('.') && !seg.ends_with(' ')
    })
}

/// Garde-fou au moment d'ecrire : le chemin final reste sous le dossier du jeu.
pub fn sous_dossier(base: &Path, rel: &str) -> Result<PathBuf, Erreur> {
    let refus = || Erreur::new(format!("Chemin hors du dossier du jeu : {}", rel.chars().take(80).collect::<String>()));
    let mut cible = base.to_path_buf();
    for c in Path::new(rel).components() {
        match c {
            std::path::Component::Normal(p) => cible.push(p),
            std::path::Component::CurDir => {}
            _ => return Err(refus()),
        }
    }
    if cible == base { Err(refus()) } else { Ok(cible) }
}

/// Fichiers graines : le HUB filtre deja ; on refiltre, ces chemins decident de ce qu'on n'ecrase pas.
pub fn lire_graines(raw: &Value) -> Vec<String> {
    static LECTEUR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z]:").unwrap());
    static REMONTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|/)\.\.(/|$)").unwrap());
    let Some(l) = raw.as_array() else { return vec![] };
    l.iter()
        .map(|x| match x {
            Value::String(s) => s.trim().replace('\\', "/"),
            Value::Null => "null".into(),
            v => v.to_string().trim().replace('\\', "/"),
        })
        .filter(|l| !l.is_empty() && l.encode_utf16().count() <= 200 && !l.starts_with('/') && !LECTEUR.is_match(l) && !REMONTE.is_match(l))
        .take(60)
        .collect()
}

/// Vrai si `rel` est une graine : chemin exact, ou sous un dossier graine.
pub fn est_graine(rel: &str, graines: &[String]) -> bool {
    graines.iter().any(|g| if g.ends_with('/') { rel.starts_with(g.as_str()) } else { rel == g })
}

/// Au-dela du seuil, recopier l'archive complete coute moins cher que N requetes.
pub fn should_use_archive(stale: usize, total: usize, seuil: f64) -> bool {
    total > 0 && stale as f64 / total as f64 > seuil
}

pub async fn download_files(base: &str, game_dir: &Path, stale: &[String], manifest: &Map<String, Value>, t: &Travail, headers: &[(String, String)], staging: Option<&Path>) -> Result<(), Erreur> {
    let taches = stale.iter().map(|rel| {
        let sha = manifest[rel].as_str().unwrap_or_default().to_string();
        let url = format!("{base}/objects/{sha}");
        let o = Options { attendu: Attendu { sha256: Some(sha.clone()), ..Default::default() }, track: t.fichier(), headers: headers.to_vec(), ..Default::default() };
        async move {
            let dest = sous_dossier(game_dir, rel)?;
            // Fichier deja recu pendant la partie precedente : il suffit de le poser.
            // `download` le reverifie par son empreinte avant de s'en contenter.
            if let Some(st) = staging {
                let pret = st.join(&sha);
                if net::exists(&pret).await {
                    if let Some(d) = dest.parent() {
                        tokio::fs::create_dir_all(d).await?;
                    }
                    let _ = tokio::fs::copy(&pret, &dest).await;
                }
            }
            net::download(&url, &dest, o).await
        }
    });
    net::run_all(taches.collect(), t.concurrency, t.compte()).await?;
    Ok(())
}

pub async fn download_archive(base: &str, game_dir: &Path, archive: &Path, t: &Travail, headers: &[(String, String)], only: HashSet<String>, on_extract: impl Fn(usize, usize) + Send + Sync + 'static) -> Result<(), Erreur> {
    let o = Options { track: t.fichier(), headers: headers.to_vec(), ..Default::default() };
    net::download(&format!("{base}/archive"), archive, o).await?;
    extract_zip(archive.to_path_buf(), game_dir.to_path_buf(), Some(only), on_extract).await?;
    let _ = tokio::fs::remove_file(archive).await;
    Ok(())
}

/// Extraction hors du fil asynchrone. Toute entree qui sortirait du dossier du
/// jeu est ignoree ; avec `only`, seuls les chemins du manifeste sortent :
/// un fichier en trop dans l'archive n'a aucune empreinte qui le garantisse.
pub async fn extract_zip(zip_path: PathBuf, dest: PathBuf, only: Option<HashSet<String>>, on_extract: impl Fn(usize, usize) + Send + Sync + 'static) -> Result<(), Erreur> {
    tokio::task::spawn_blocking(move || -> Result<(), Erreur> {
        let f = std::fs::File::open(&zip_path)?;
        let mut z = zip::ZipArchive::new(std::io::BufReader::new(f)).map_err(|e| Erreur::new(format!("archive illisible : {e}")))?;
        let n = z.len();
        for k in 0..n {
            on_extract(k + 1, n);
            let mut e = z.by_index(k).map_err(|e| Erreur::new(format!("archive illisible : {e}")))?;
            // Nom illisible : fichier ignore, la relecture du manifeste le retelechargera.
            let Ok(nom) = e.name().map(|n| n.into_owned()) else { continue };
            // Memes refus partout : sous Linux, « ..\\x » et « C:x » sont de simples noms de fichier,
            // et `enclosed_name` rend un chemin absolu relatif au lieu de le refuser.
            if nom.starts_with(['/', '\\']) || nom.contains(':') || (!cfg!(windows) && nom.contains('\\')) {
                continue;
            }
            let Some(rel) = e.enclosed_name() else { continue };
            let cible = dest.join(rel);
            if !cible.starts_with(&dest) || cible == dest {
                continue;
            }
            if e.is_dir() {
                if only.is_none() {
                    std::fs::create_dir_all(&cible)?;
                }
                continue;
            }
            if let Some(o) = &only {
                if !o.contains(&nom.replace('\\', "/")) {
                    continue;
                }
            }
            if let Some(d) = cible.parent() {
                std::fs::create_dir_all(d)?;
            }
            let mut out = std::fs::File::create(&cible)?;
            std::io::copy(&mut e, &mut out)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| Erreur::new(e.to_string()))?
}

/// Relecture de ce que l'archive vient de poser : l'archive seule ne prouve rien.
/// Rend les fichiers conformes avec ce qui a ete mesure, et ceux a retelecharger.
pub async fn verify_extracted(game_dir: &Path, rels: &[String], manifest: &Map<String, Value>, concurrency: usize, progres: impl FnMut(usize, usize)) -> Result<(crate::state::Etat, Vec<String>), Erreur> {
    let ok = Mutex::new(crate::state::Etat::default());
    let bad = Mutex::new(Vec::new());
    let taches = rels.iter().map(|rel| {
        let (ok, bad) = (&ok, &bad);
        async move {
            let r = async {
                let file = sous_dossier(game_dir, rel)?;
                let st = tokio::fs::metadata(&file).await?;
                let hash = net::file_hash(&file, Algo::Sha256).await?;
                Ok::<_, Erreur>((st, hash))
            }
            .await;
            match r {
                Ok((st, hash)) if manifest[rel].as_str() == Some(hash.as_str()) => {
                    ok.lock().unwrap().poser(rel, &crate::state::Fiche { size: st.len(), mtime: crate::state::mtime_ms(&st), hash });
                }
                _ => bad.lock().unwrap().push(rel.clone()),
            }
            Ok::<(), Erreur>(())
        }
    });
    net::run_all(taches.collect(), concurrency, progres).await?;
    Ok((ok.into_inner().unwrap(), bad.into_inner().unwrap()))
}

/// Poids de l'archive complete, lu dans l'en-tete sans rien telecharger.
pub async fn archive_size(base: &str, headers: &[(String, String)]) -> Result<u64, Erreur> {
    let r = entetes(net::client().get(format!("{base}/archive")), headers).timeout(std::time::Duration::from_secs(8)).send().await;
    match r {
        Ok(res) if res.status().is_success() => res.headers().get("content-length").and_then(|v| v.to_str().ok()?.parse().ok()).map_or_else(|| Err(Erreur::new("poids de l'archive inconnu")), Ok),
        Ok(res) => Err(Erreur::new(format!("HTTP {}", res.status().as_u16()))),
        Err(e) => Err(Erreur::new(net::texte_reqwest(&e))),
    }
}

/// Supprime ce qui n'est pas au manifeste dans les dossiers stricts (mods), en
/// epargnant ceux du joueur. Cote client c'est du confort, pas de l'anti-triche.
pub async fn cleanup(manifest: &Map<String, Value>, game_dir: &Path, keep: &[String], strict: &[String], allowed_hashes: &[String]) -> Result<Vec<String>, Erreur> {
    let known: HashSet<PathBuf> = manifest.keys().filter_map(|r| sous_dossier(game_dir, r).ok()).collect();
    let allowed: HashSet<&String> = allowed_hashes.iter().collect();
    let mut removed = vec![];
    for folder in strict {
        if !chemin_sur(folder) {
            continue;
        }
        let dir = sous_dossier(game_dir, folder)?;
        if !net::exists(&dir).await {
            continue;
        }
        for file in walk(&dir)? {
            if known.contains(&file) {
                continue;
            }
            let rel = file.strip_prefix(game_dir).unwrap_or(&file).to_string_lossy().replace('\\', "/");
            if keep.iter().any(|k| rel.starts_with(&format!("{k}/"))) {
                continue;
            }
            if !allowed.is_empty() {
                let h = net::file_hash(&file, Algo::Sha256).await?;
                if allowed.contains(&h) {
                    continue;
                }
            }
            // Un jar reste en place serait charge par Fabric : mieux vaut s'arreter.
            match tokio::fs::remove_file(&file).await {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            }
            removed.push(rel);
        }
    }
    Ok(removed)
}

fn walk(dir: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut out = vec![];
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        let p = e.path();
        if e.file_type()?.is_dir() {
            out.extend(walk(&p)?);
        } else {
            out.push(p);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chemins() {
        assert!(chemin_sur("mods/sodium.jar"));
        assert!(chemin_sur("config/a b/c.json"));
        assert!(!chemin_sur("../x"));
        assert!(!chemin_sur("mods/../../x"));
        assert!(!chemin_sur("/etc/x"));
        assert!(!chemin_sur("mods\\x.jar"));
        assert!(!chemin_sur("C:/x"));
        assert!(!chemin_sur("mods/con.txt"));
        assert!(!chemin_sur("mods/x."));
        assert!(!chemin_sur("mods//x"));
        assert!(sous_dossier(Path::new("C:/jeu"), "../x").is_err());
        assert!(est_graine("config/a.json", &["config/".into()]));
        assert!(!est_graine("configs/a.json", &["config/".into()]));
        assert!(should_use_archive(4, 10, 0.3));
        assert!(!should_use_archive(3, 10, 0.3));
    }
}

#[cfg(test)]
mod extraction {
    use super::*;
    use std::io::Write;

    /// Une archive piegee ne pose rien hors du dossier du jeu, ni rien hors du manifeste.
    #[tokio::test]
    async fn archive_piegee() {
        let racine = std::env::temp_dir().join(format!("launcher-tauri-essai-zip-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&racine);
        let jeu = racine.join("jeu");
        std::fs::create_dir_all(&jeu).unwrap();
        let zip = racine.join("a.zip");
        {
            let mut w = zip::ZipWriter::new(std::fs::File::create(&zip).unwrap());
            let o = zip::write::SimpleFileOptions::default();
            for nom in ["mods/a.jar", "../evil1.txt", "mods/../../evil2.txt", "/evil3.txt", "C:/evil4.txt", "..\\evil5.txt", "options.txt", "mods/../mods/b.jar"] {
                w.start_file(nom, o).unwrap();
                w.write_all(nom.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        }
        let only: HashSet<String> = ["mods/a.jar", "../evil1.txt", "mods/../../evil2.txt", "/evil3.txt", "C:/evil4.txt", "..\\evil5.txt"].iter().map(|s| s.to_string()).collect();
        extract_zip(zip.clone(), jeu.clone(), Some(only), |_, _| {}).await.unwrap();
        assert_eq!(std::fs::read_to_string(jeu.join("mods/a.jar")).unwrap(), "mods/a.jar");
        assert!(!jeu.join("options.txt").exists(), "hors manifeste");
        let mut poses = vec![];
        for e in walk_sync(&racine) {
            poses.push(e.strip_prefix(&racine).unwrap().to_string_lossy().replace('\\', "/"));
        }
        poses.sort();
        assert_eq!(poses, vec!["a.zip", "jeu/mods/a.jar"]);

        // Sans filtre (archive complete) : les entrees qui sortent sont ignorees, comme Electron.
        let jeu2 = racine.join("jeu2");
        std::fs::create_dir_all(&jeu2).unwrap();
        extract_zip(zip, jeu2.clone(), None, |_, _| {}).await.unwrap();
        assert!(jeu2.join("options.txt").exists() && jeu2.join("mods/b.jar").exists());
        assert!(!racine.join("evil1.txt").exists() && !racine.join("evil2.txt").exists() && !racine.join("evil5.txt").exists());
        assert!(!std::path::Path::new("/evil3.txt").exists() && !std::path::Path::new("C:/evil4.txt").exists());
    }

    fn walk_sync(d: &Path) -> Vec<PathBuf> {
        let mut v = vec![];
        for e in std::fs::read_dir(d).unwrap().flatten() {
            if e.path().is_dir() {
                v.extend(walk_sync(&e.path()));
            } else {
                v.push(e.path());
            }
        }
        v
    }
}
