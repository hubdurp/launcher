//! Portage de `src/core/packs.js` : packs de textures et shaders d'un serveur
//! (`resourcepacks`, `shaderpacks`). Le menage du modpack n'y touche jamais ;
//! ceux que le modpack fournit sont montres comme tels et ne se retirent pas d'ici.

use crate::mods::{comparer_fr, safe_name, zip_names};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const MAX_ZIP: u64 = 2 * 1024 * 1024 * 1024;

pub fn kind_dir(kind: &str) -> Result<(&'static str, &'static str), String> {
    match kind {
        "textures" => Ok(("resourcepacks", "pack de textures")),
        "shaders" => Ok(("shaderpacks", "shader")),
        _ => Err("Type de pack inconnu".into()),
    }
}

pub fn packs_dir(game_dir: &Path, kind: &str) -> Result<PathBuf, String> {
    Ok(game_dir.join(kind_dir(kind)?.0))
}

fn est_zip(n: &str) -> bool {
    n.to_lowercase().ends_with(".zip")
}

/// Est-ce un pack du bon type ? Un zip mal fait ne marcherait pas en jeu : autant le dire tout de suite.
fn check(file: &Path, kind: &str, dossier: bool) -> Option<String> {
    if dossier {
        let probe = if kind == "textures" { "pack.mcmeta" } else { "shaders" };
        return if file.join(probe).exists() { None } else { Some("dossier sans pack à l’intérieur".into()) };
    }
    if !est_zip(&file.to_string_lossy()) {
        return Some("ce n’est ni un .zip ni un dossier".into());
    }
    let Some(names) = zip_names(file, 20000) else { return Some("archive illisible".into()) };
    let ok = if kind == "textures" { names.iter().any(|n| n == "pack.mcmeta") } else { names.iter().any(|n| n.starts_with("shaders/")) };
    if ok {
        return None;
    }
    // Pack range dans un sous-dossier de l'archive : la cause la plus courante.
    let niche = names.iter().any(|n| {
        let mut p = n.splitn(2, '/');
        let (a, b) = (p.next().unwrap_or(""), p.next());
        !a.is_empty() && b.is_some_and(|b| if kind == "textures" { b == "pack.mcmeta" } else { b.starts_with("shaders/") })
    });
    Some(if niche { "le pack est dans un sous-dossier de l’archive : Minecraft ne le lira pas".into() } else { format!("ce n’est pas un {}", kind_dir(kind).map(|k| k.1).unwrap_or("")) })
}

/// Fichiers annexes qu'Iris range a cote des shaders (reglages en .txt) : pas des packs.
fn is_pack_entry(n: &str) -> bool {
    let l = n.to_lowercase();
    !n.starts_with('.') && !l.ends_with(".txt") && !l.ends_with(".json") && !l.ends_with(".properties")
}

/// Packs presents. `server` : chemins du manifeste du modpack.
pub fn list(game_dir: &Path, kind: &str, server: &HashSet<String>) -> Result<Vec<Value>, String> {
    let (sous, _) = kind_dir(kind)?;
    let dir = game_dir.join(sous);
    let mut out = vec![];
    for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let dossier = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if !is_pack_entry(&name) || (!dossier && !est_zip(&name)) {
            continue;
        }
        let Ok(st) = std::fs::metadata(dir.join(&name)) else { continue };
        out.push(json!({
            "file": name,
            "name": if est_zip(&name) { name[..name.len() - 4].to_string() } else { name.clone() },
            "folder": dossier,
            "size": if dossier { Value::Null } else { json!(st.len()) },
            "server": server.contains(&format!("{sous}/{name}")),
            "mtime": crate::state::mtime_ms(&st),
        }));
    }
    out.sort_by(|a, b| comparer_fr(a["name"].as_str().unwrap_or(""), b["name"].as_str().unwrap_or("")));
    Ok(out)
}

fn copier_dossier(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for e in std::fs::read_dir(src)? {
        let e = e?;
        if e.file_type()?.is_dir() {
            copier_dossier(&e.path(), &dst.join(e.file_name()))?;
        } else {
            std::fs::copy(e.path(), dst.join(e.file_name()))?;
        }
    }
    Ok(())
}

/// Copie des packs choisis. Un pack du meme nom est remplace, sauf s'il vient du modpack.
pub fn add(game_dir: &Path, kind: &str, sources: &[PathBuf], server: &HashSet<String>) -> Result<Value, String> {
    let (sous, _) = kind_dir(kind)?;
    let dir = game_dir.join(sous);
    std::fs::create_dir_all(&dir).map_err(|e| crate::net::texte_io(&e))?;
    let mut added = vec![];
    let mut refused = vec![];
    let r = |n: &str, why: &str| json!({ "name": n, "reason": why });
    for src in sources {
        let label = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (Some(name), Ok(st)) = (safe_name(&label), std::fs::metadata(src)) else {
            refused.push(r(&label, "introuvable"));
            continue;
        };
        if st.is_file() && st.len() > MAX_ZIP {
            refused.push(r(&label, "fichier trop lourd"));
            continue;
        }
        if let Some(p) = check(src, kind, st.is_dir()) {
            refused.push(r(&label, &p));
            continue;
        }
        if server.contains(&format!("{sous}/{name}")) {
            refused.push(r(&label, "déjà fourni par le modpack"));
            continue;
        }
        let target = dir.join(&name);
        if std::path::absolute(src).ok() == std::path::absolute(&target).ok() {
            continue;
        }
        let _ = if target.is_dir() { std::fs::remove_dir_all(&target) } else { std::fs::remove_file(&target) };
        let res = if st.is_dir() { copier_dossier(src, &target) } else { std::fs::copy(src, &target).map(|_| ()) };
        res.map_err(|e| crate::net::texte_io(&e))?;
        added.push(Value::from(if est_zip(&name) { name[..name.len() - 4].to_string() } else { name }));
    }
    Ok(json!({ "added": added, "refused": refused }))
}

/// Un pack de la liste, jamais un chemin venu d'ailleurs.
pub fn pack_path(game_dir: &Path, kind: &str, file: &str) -> Result<PathBuf, String> {
    let found = list(game_dir, kind, &HashSet::new())?.into_iter().find(|p| p["file"] == file);
    match found {
        Some(p) => Ok(packs_dir(game_dir, kind)?.join(p["file"].as_str().unwrap_or(""))),
        None => Err("Pack introuvable".into()),
    }
}

/// Installations qui ont des packs de ce type, la plus fournie d'abord.
pub fn sources(installs: &[crate::options::Installation], kind: &str) -> Result<Vec<(crate::options::Installation, usize)>, String> {
    let mut out = vec![];
    for i in installs {
        let n = list(&i.dir, kind, &HashSet::new())?.len();
        if n > 0 {
            out.push((i.clone(), n));
        }
    }
    out.sort_by(|a, b| b.1.cmp(&a.1));
    out.truncate(12);
    Ok(out)
}
