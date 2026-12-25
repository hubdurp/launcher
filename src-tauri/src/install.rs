//! Portage de `src/core/install.js` : tout ce qu'il faut pour lancer.
//!
//! Deux couches distinctes, volontairement : vanilla + loader, decrits par les
//! metadonnees officielles ; le pack du serveur, decrit par notre manifeste.

use crate::mojang::{self, Travail};
use crate::net::Erreur;
use crate::paths::{layout, Chemins};
use crate::progress::{Etape, Suivi};
use crate::{fabric, mods, pack, state};
use serde_json::Value;
use std::collections::HashSet;
use std::path::PathBuf;

/// Etapes montrees au joueur, dans l'ordre. Le lancement du jeu s'y ajoute cote interface.
pub static STEPS: [Etape; 5] = [
    Etape { key: "prepare", label: "Préparation" },
    Etape { key: "java", label: "Java" },
    Etape { key: "game", label: "Minecraft" },
    Etape { key: "assets", label: "Ressources" },
    Etape { key: "pack", label: "Contenu du serveur" },
];

/// Ce que `resolveInstance` rend d'utile a l'installation.
#[derive(Clone)]
pub struct Cible {
    pub id: String,
    pub minecraft: String,
    pub loader: String,
    pub pack_base_url: String,
    pub pack_headers: Vec<(String, String)>,
    pub keep_folders: Vec<String>,
    pub strict_folders: Vec<String>,
    pub allowed_hashes: Vec<String>,
    pub archive_threshold: f64,
    pub concurrency: usize,
}

pub struct Options {
    pub concurrency: usize,
    pub repair: bool,
    /// Type du compte qui jouera (`msa`, `mojang`, `offline`).
    pub compte: Option<String>,
    pub note: Box<dyn Fn(String) + Send + Sync>,
}

pub struct Installe {
    pub paths: Chemins,
    pub java_bin: PathBuf,
    pub version: Value,
    pub asset_index_id: String,
    pub classpath: Vec<PathBuf>,
    pub allow_custom_mods: bool,
    pub vigie: bool,
    pub custom_policy: mods::Politique,
    pub build: Option<i64>,
    pub bilan: Value,
}

fn emplacement(rel: &str, dir: &std::path::Path) -> PathBuf {
    pack::sous_dossier(dir, rel).unwrap_or_else(|_| dir.join("__refuse__"))
}

pub async fn install(cfg: &Cible, suivi: &Suivi, opts: &Options) -> Result<Installe, Erreur> {
    let paths = layout(&cfg.id);
    let concurrency = if opts.concurrency > 0 { opts.concurrency } else { cfg.concurrency.max(1) };
    let full = opts.repair;
    let t = Travail { concurrency, suivi: Some(suivi.clone()), full };

    for d in [&paths.instance, &paths.libraries, &paths.assets, &paths.natives, &paths.mods] {
        tokio::fs::create_dir_all(d).await?;
    }

    suivi.step("prepare", "Lecture des versions", (0.0, 1.0));
    let loader_version = if cfg.loader == "latest" { fabric::latest_loader().await? } else { cfg.loader.clone() };
    let (vanilla, loader_profile) = tokio::try_join!(mojang::version_json(&cfg.minecraft), fabric::profile(&cfg.minecraft, &loader_version))?;
    let version = fabric::merge(&vanilla, &loader_profile);

    suivi.step("java", if full { "Vérification de Java" } else { "Java" }, (0.0, 1.0));
    let composant = version["javaVersion"]["component"].as_str().unwrap_or("java-runtime-delta").to_string();
    let java_bin = mojang::ensure_java(&composant, &paths.java, &t).await?;

    suivi.step("game", "Minecraft", (0.0, 0.45));
    let version_dir = paths.versions.join(version["inheritsFrom"].as_str().unwrap_or_default());
    suivi.single();
    let client_jar = mojang::download_client(&vanilla, &version_dir, &t).await?;
    suivi.step("game", "Bibliothèques du jeu", (0.45, 0.9));
    let vanilla_libs = mojang::download_libraries(&vanilla, &paths.libraries, &t).await?;
    suivi.step("game", "Fabric", (0.9, 1.0));
    let loader_libs = fabric::download_loader_libraries(&loader_profile, &paths.libraries, &t).await?;

    suivi.step("assets", if full { "Vérification des ressources" } else { "Ressources du jeu" }, (0.0, 1.0));
    let asset_index_id = mojang::download_assets(&vanilla, &paths, &t).await?;

    // L'agent authlib ne sert qu'aux sessions de jeu du HUB, fermees tant que
    // seuls les comptes Microsoft jouent : il sera porte avec les comptes.
    if opts.compte.as_deref() == Some("mojang") {
        return Err(Erreur::new("Pas encore porté : authlib-injector (compte de jeu du HUB)"));
    }

    // Les bibliotheques du loader passent avant celles du jeu, le client.jar ferme la marche.
    let mut classpath = loader_libs;
    classpath.extend(vanilla_libs);
    classpath.push(client_jar);

    if cfg.pack_base_url.is_empty() {
        // Aucun pack : un Fabric nu suffit a verifier toute la chaine.
        return Ok(Installe {
            paths,
            java_bin,
            version,
            asset_index_id,
            classpath,
            allow_custom_mods: false,
            vigie: false,
            custom_policy: mods::Politique::default(),
            build: None,
            bilan: Value::Null,
        });
    }

    suivi.step("pack", "Vérification du contenu du serveur", (0.0, 0.15));
    // Le hub ne sert le pack qu'au joueur autorise : chaque requete porte son jeton.
    let headers = &cfg.pack_headers;
    let remote = pack::fetch_manifest(&cfg.pack_base_url, &paths.manifest, headers).await?;
    // Les mods optionnels decoches sortent du manifeste : ni telecharges, ni gardes.
    let manifest = mods::apply_choices(&remote.files, &remote.mods, &mods::load_choices(&paths.instance));
    let total = manifest.len();

    let previous = state::load(&paths.instance).await;
    let mut checked = state::diff(&manifest, &paths.instance, &previous, concurrency, full, t.compte()).await?;
    // Graines deja presentes : le joueur les a peut-etre retouchees, on n'y touche plus.
    let graines = &remote.seed;
    let mut gardees = vec![];
    let mut stale = vec![];
    for rel in &checked.stale {
        if !graines.is_empty() && pack::est_graine(rel, graines) && tokio::fs::metadata(emplacement(rel, &paths.instance)).await.is_ok() {
            gardees.push(rel.clone());
        } else {
            stale.push(rel.clone());
        }
    }
    if !gardees.is_empty() {
        (opts.note)(format!("{} fichier(s) de reglages gardes tels quels", gardees.len()));
    }

    // Fichiers recus en avance pendant une partie : poses sans retelecharger.
    let staging = paths.root.join("staging").join(&cfg.id);
    let prepares = std::fs::read_dir(&staging).map(|r| r.count()).unwrap_or(0);
    if prepares == 0 && pack::should_use_archive(stale.len(), total, cfg.archive_threshold) {
        suivi.step("pack", "Téléchargement du contenu du serveur", (0.15, 0.8));
        suivi.single();
        // L'archive reecrit tout : les graines du joueur sont mises de cote puis remises.
        let mut de_cote = vec![];
        for rel in &gardees {
            if let Ok(d) = tokio::fs::read(emplacement(rel, &paths.instance)).await {
                de_cote.push((rel.clone(), d));
            }
        }
        let only: HashSet<String> = manifest.keys().cloned().collect();
        let s2 = suivi.clone();
        pack::download_archive(&cfg.pack_base_url, &paths.instance, &paths.archive, &t, headers, only, move |done, count| {
            if done == 1 {
                s2.step("pack", "Installation du contenu du serveur", (0.8, 0.9));
            }
            s2.count(done, count);
        })
        .await?;
        for (rel, data) in de_cote {
            tokio::fs::write(emplacement(&rel, &paths.instance), data).await?;
        }
        // Chaque fichier extrait est rehache contre le manifeste ; ce qui ne colle
        // pas est redemande un par un, par son empreinte.
        suivi.step("pack", "Vérification du contenu du serveur", (0.9, 1.0));
        let a_verifier: Vec<String> = manifest.keys().filter(|r| !gardees.contains(r)).cloned().collect();
        let (ok, bad) = pack::verify_extracted(&paths.instance, &a_verifier, &manifest, concurrency, t.compte()).await?;
        if !bad.is_empty() {
            (opts.note)(format!("{} fichier(s) de l'archive non conformes, retelecharges", bad.len()));
            pack::download_files(&cfg.pack_base_url, &paths.instance, &bad, &manifest, &t, headers, None).await?;
        }
        // L'etat ne retient que des empreintes mesurees ici, ou garanties par le telechargement unitaire.
        checked.state = state::Etat { manifest_hash: Some(state::manifest_hash(&manifest)), files: ok.files };
        state::record(&mut checked.state, &paths.instance, &bad, &manifest).await;
    } else if !stale.is_empty() {
        let libelle = if stale.len() > 1 { format!("Mise à jour de {} fichiers du serveur", stale.len()) } else { "Mise à jour d’un fichier du serveur".into() };
        suivi.step("pack", &libelle, (0.15, 1.0));
        pack::download_files(&cfg.pack_base_url, &paths.instance, &stale, &manifest, &t, headers, (prepares > 0).then_some(staging.as_path())).await?;
        state::record(&mut checked.state, &paths.instance, &stale, &manifest).await;
        checked.state.manifest_hash = Some(state::manifest_hash(&manifest));
    }

    state::save(&paths.instance, &checked.state).await?;
    if prepares > 0 {
        let _ = tokio::fs::remove_dir_all(&staging).await;
    }

    let removed = pack::cleanup(&manifest, &paths.instance, &cfg.keep_folders, &cfg.strict_folders, &cfg.allowed_hashes).await?;
    if !removed.is_empty() {
        (opts.note)(format!("{} fichier(s) hors modpack retire(s) du dossier mods", removed.len()));
    }

    Ok(Installe {
        paths,
        java_bin,
        version,
        asset_index_id,
        classpath,
        allow_custom_mods: remote.mods["allowCustom"] == true,
        vigie: remote.vigie,
        custom_policy: mods::custom_policy(&remote.mods),
        build: remote.build,
        bilan: serde_json::json!({ "total": total, "verifie": checked.verified, "remplaces": stale.len(), "gardes": gardees.len() }),
    })
}

/// Mise a jour preparee pendant la partie : les fichiers nouveaux ou changes du
/// modpack sont telecharges dans staging/<id>, sans toucher au dossier du jeu qui
/// tourne. Le lancement suivant les pose sans attendre. Debit volontairement
/// modeste : le joueur est en jeu. Rend la publication et le nombre de fichiers.
pub async fn prepare_update(cfg: &Cible, build: Option<i64>, note: impl Fn(String)) -> Result<Option<(i64, usize)>, Erreur> {
    if cfg.pack_base_url.is_empty() {
        return Ok(None);
    }
    let paths = layout(&cfg.id);
    let prochain = PathBuf::from(format!("{}.prochain", paths.manifest.display()));
    let remote = pack::fetch_manifest(&cfg.pack_base_url, &prochain, &cfg.pack_headers).await?;
    let Some(b) = remote.build.filter(|b| Some(*b) != build) else { return Ok(None) };
    let manifest = mods::apply_choices(&remote.files, &remote.mods, &mods::load_choices(&paths.instance));
    let previous = state::load(&paths.instance).await;
    let checked = state::diff(&manifest, &paths.instance, &previous, 4, false, |_, _| {}).await?;
    let mut n = 0;
    // Un meme contenu sous plusieurs chemins ne se telecharge qu'une fois : rangement par empreinte.
    let mut par_empreinte = serde_json::Map::new();
    for rel in &checked.stale {
        if pack::est_graine(rel, &remote.seed) && tokio::fs::metadata(emplacement(rel, &paths.instance)).await.is_ok() {
            continue;
        }
        n += 1;
        par_empreinte.insert(manifest[rel].as_str().unwrap_or_default().to_string(), manifest[rel].clone());
    }
    if n == 0 {
        return Ok(Some((b, 0)));
    }
    let staging = paths.root.join("staging").join(&cfg.id);
    let t = Travail { concurrency: 2, suivi: None, full: false };
    let cles: Vec<String> = par_empreinte.keys().cloned().collect();
    pack::download_files(&cfg.pack_base_url, &staging, &cles, &par_empreinte, &t, &cfg.pack_headers, None).await?;
    note(format!("{n} fichier(s) de la version {b} prepares pendant la partie"));
    Ok(Some((b, n)))
}

/// Poids d'une premiere installation : ce qui manque du jeu plus le contenu du serveur.
/// Une estimation pour le bouton ; elle ne decide de rien.
pub async fn estimate(cfg: &Cible) -> Result<u64, Erreur> {
    let paths = layout(&cfg.id);
    let vanilla = mojang::version_json(&cfg.minecraft).await?;
    let la = |p: PathBuf| async move { tokio::fs::metadata(p).await.is_ok() };
    let mut bytes = 0u64;
    let id = vanilla["id"].as_str().unwrap_or_default();
    if !la(paths.versions.join(id).join(format!("{id}.jar"))).await {
        bytes += vanilla["downloads"]["client"]["size"].as_u64().unwrap_or(0);
    }
    for l in mojang::usable_libraries(&vanilla) {
        let a = &l["downloads"]["artifact"];
        if !la(paths.libraries.join(a["path"].as_str().unwrap_or_default())).await {
            bytes += a["size"].as_u64().unwrap_or(0);
        }
    }
    let stamp: Option<Value> = tokio::fs::read(paths.assets.join(".verified.json")).await.ok().and_then(|b| serde_json::from_slice(&b).ok());
    if stamp.as_ref().map(|s| s[vanilla["assetIndex"]["id"].as_str().unwrap_or_default()].is_null()).unwrap_or(true) {
        bytes += vanilla["assetIndex"]["totalSize"].as_u64().unwrap_or(0);
    }
    bytes += mojang::java_missing_bytes(vanilla["javaVersion"]["component"].as_str().unwrap_or("java-runtime-delta"), &paths.java).await?;
    if !cfg.pack_base_url.is_empty() {
        bytes += pack::archive_size(&cfg.pack_base_url, &cfg.pack_headers).await?;
    }
    Ok(bytes)
}

/// Lecture d'un manifeste garde sur le disque (`saved`) : fichiers et bloc mods.
pub fn manifeste_garde(id: &str) -> Option<Value> {
    std::fs::read(layout(id).manifest).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

pub fn fichiers_du_pack(id: &str) -> HashSet<String> {
    manifeste_garde(id).and_then(|m| m["files"].as_object().map(|f| f.keys().cloned().collect())).unwrap_or_default()
}
