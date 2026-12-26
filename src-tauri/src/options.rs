//! Portage de `src/core/options.js` : reprise des reglages d'une autre
//! installation de Minecraft, et reglages du launcher ecrits dans options.txt.
//!
//! Seuls les reglages qui tiennent au joueur passent (touches, souris, champ de
//! vision, volumes, langue) : les reglages graphiques sont ceux du modpack.

use regex::Regex;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

static KEEP: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"^key_",
        r"^soundCategory_",
        r"^(mouseSensitivity|mouseWheelSensitivity|rawMouseInput|invertYMouse|invertXMouse|discrete_mouse_scroll)$",
        r"^(fov|fovEffectScale|gamma|guiScale|lang|autoJump|toggleCrouch|toggleSprint|sprintWindow)$",
        r"^(chatScale|chatOpacity|textBackgroundOpacity|chatLineSpacing|darkMojangStudiosBackground)$",
    ]
    .iter()
    .map(|r| Regex::new(r).unwrap())
    .collect()
});
/// Touches au format actuel du jeu (depuis 1.13) : un ancien code numerique serait mal relu.
static KEY_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^key\.(keyboard|mouse)\.[a-z0-9.]+$").unwrap());

fn kept(name: &str, value: &str) -> bool {
    KEEP.iter().any(|r| r.is_match(name)) && (!name.starts_with("key_") || KEY_VALUE.is_match(value))
}

fn parse(text: &str) -> Vec<(String, String)> {
    text.split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .filter_map(|l| {
            let i = l.find(':')?;
            (i > 0).then(|| (l[..i].to_string(), l[i + 1..].to_string()))
        })
        .collect()
}

fn dirs(parent: &Path) -> Vec<String> {
    std::fs::read_dir(parent)
        .map(|r| r.flatten().filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false)).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default()
}

#[derive(Clone, Debug)]
pub struct Installation {
    pub key: String,
    pub label: String,
    pub dir: PathBuf,
}

/// Dossiers de jeu des autres installations de Minecraft sur ce PC.
/// `others` : (id, nom, dossier) des autres serveurs de ce launcher.
pub fn installations(others: &[(String, String, PathBuf)]) -> Vec<Installation> {
    #[cfg(windows)]
    let (home, appdata) = {
        let h = std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_default();
        let a = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| h.join("AppData").join("Roaming"));
        (h, a)
    };
    #[cfg(target_os = "linux")]
    let (home, appdata) = (crate::unix::maison(), crate::linux::donnees());
    #[cfg(target_os = "macos")]
    let (home, appdata) = (crate::unix::maison(), crate::mac::donnees());
    // CurseForge et le jeu officiel changent de place sous macOS.
    let mac = cfg!(target_os = "macos");
    let mut found = vec![];
    let mut add = |key: String, label: String, dir: PathBuf| found.push(Installation { key, label, dir });
    for (id, name, dir) in others {
        add(format!("hub:{id}"), format!("{name} (ce launcher)"), dir.clone());
    }
    add("minecraft".into(), "Launcher Minecraft officiel".into(), if cfg!(target_os = "linux") { home.join(".minecraft") } else { appdata.join(if mac { "minecraft" } else { ".minecraft" }) });
    let groups: [(&str, &str, PathBuf, &[&str]); 6] = [
        ("modrinth", "Modrinth", appdata.join("ModrinthApp").join("profiles"), &[""]),
        ("modrinth-old", "Modrinth", appdata.join("com.modrinth.theseus").join("profiles"), &[""]),
        ("curseforge", "CurseForge", home.join(if mac { "Documents/curseforge" } else { "curseforge" }).join("minecraft").join("Instances"), &[""]),
        ("prism", "Prism Launcher", appdata.join("PrismLauncher").join("instances"), &[".minecraft", "minecraft"]),
        // Versions Flatpak, sous Linux ; ailleurs ces dossiers n'existent pas.
        ("prism-flatpak", "Prism Launcher", home.join(".var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher/instances"), &[".minecraft", "minecraft"]),
        ("modrinth-flatpak", "Modrinth", home.join(".var/app/com.modrinth.ModrinthApp/data/ModrinthApp/profiles"), &[""]),
    ];
    for (key, label, parent, subs) in groups {
        for name in dirs(&parent) {
            for sub in subs {
                let d = if sub.is_empty() { parent.join(&name) } else { parent.join(&name).join(sub) };
                add(format!("{key}:{name}:{sub}"), format!("{label} · {name}"), d);
            }
        }
    }
    found
}

pub struct Source {
    pub key: String,
    pub label: String,
    pub file: PathBuf,
    pub mtime: f64,
}

/// Installations dont on peut reprendre les reglages, la plus recemment utilisee d'abord.
pub fn sources(others: &[(String, String, PathBuf)]) -> Vec<Source> {
    let mut out: Vec<Source> = installations(others)
        .into_iter()
        .filter_map(|i| {
            let file = i.dir.join("options.txt");
            let st = std::fs::metadata(&file).ok()?;
            (st.is_file() && st.len() > 0 && st.len() < 1_048_576).then(|| Source { key: i.key, label: i.label, mtime: crate::state::mtime_ms(&st), file })
        })
        .collect();
    out.sort_by(|a, b| b.mtime.total_cmp(&a.mtime));
    out.truncate(8);
    out
}

/// Un octet hors UTF-8 (pack nomme par un vieil outil) ne rend pas le fichier illisible.
fn lire_texte(f: &Path) -> std::io::Result<String> {
    Ok(String::from_utf8_lossy(&std::fs::read(f)?).into_owned())
}

/// Fusionne les reglages du joueur de `source` dans `target`. Rend le nombre de reglages repris.
pub fn import_into(source: &Path, target: &Path) -> std::io::Result<usize> {
    let src = parse(&lire_texte(source)?);
    // Ordre de la source, derniere valeur gardee : comme une Map de JavaScript.
    let mut wanted: Vec<(String, String)> = vec![];
    for (n, v) in src.iter().filter(|(n, v)| kept(n, v)) {
        match wanted.iter_mut().find(|(k, _)| k == n) {
            Some(e) => e.1 = v.clone(),
            None => wanted.push((n.clone(), v.clone())),
        }
    }
    if wanted.is_empty() {
        return Ok(0);
    }
    let lines: Vec<(String, String)> = match lire_texte(target) {
        // Un fichier present mais illisible ne doit pas etre pris pour un fichier absent.
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        Err(_) => {
            // Fichier neuf : la ligne `version` de la source dit au jeu de quel format il s'agit.
            let mut l: Vec<_> = src.iter().find(|(n, _)| n == "version").cloned().into_iter().collect();
            l.extend(wanted.iter().cloned());
            l
        }
        Ok(existing) => {
            let mut seen = HashSet::new();
            let mut l: Vec<_> = parse(&existing)
                .into_iter()
                .map(|(n, v)| match wanted.iter().find(|(k, _)| *k == n) {
                    Some((_, w)) => {
                        seen.insert(n.clone());
                        (n, w.clone())
                    }
                    None => (n, v),
                })
                .collect();
            l.extend(wanted.iter().filter(|(n, _)| !seen.contains(n)).cloned());
            // L'original reste a cote : un import regrette se defait a la main.
            let _ = std::fs::copy(target, PathBuf::from(format!("{}.avant-import", target.display())));
            l
        }
    };
    if let Some(d) = target.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::fs::write(target, format!("{}\n", lines.iter().map(|(n, v)| format!("{n}:{v}")).collect::<Vec<_>>().join("\n")))?;
    Ok(wanted.len())
}

/// Applique les reglages choisis dans le launcher a `options.txt` (`applyGameSettings`).
///
/// `deja` tient les valeurs ecrites au lancement precedent de cette instance :
/// une cle que le launcher n'a pas changee depuis n'est pas reecrite, sinon une
/// limite d'images ou une distance reglee en jeu repartait a chaque lancement.
/// Renvoie les valeurs voulues, a garder pour le prochain appel (`None` si le
/// fichier n'existe pas encore).
pub async fn apply_game_settings(file: &Path, r: &serde_json::Value, deja: &serde_json::Value) -> std::io::Result<Option<serde_json::Map<String, serde_json::Value>>> {
    use serde_json::Value;
    let texte = match lire_texte(file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        t => t?,
    };
    let mut voulu: Vec<(&str, String)> = vec![];
    let borne = |v: &Value, min: f64, max: f64| v.as_f64().filter(|x| x.is_finite()).map(|x| crate::magasin::arrondi(x).clamp(min, max) as i64);
    if let Some(n) = borne(&r["renderDistance"], 2.0, 32.0) {
        voulu.push(("renderDistance", n.to_string()));
    }
    if let Some(n) = borne(&r["simulationDistance"], 5.0, 32.0) {
        voulu.push(("simulationDistance", n.to_string()));
    }
    if let Some(n) = borne(&r["maxFps"], 10.0, 260.0) {
        voulu.push(("maxFps", n.to_string()));
    }
    if let Some(b) = r["fullscreen"].as_bool() {
        voulu.push(("fullscreen", b.to_string()));
    }
    let valeurs: serde_json::Map<String, Value> = voulu.iter().map(|(k, v)| ((*k).to_string(), Value::from(v.clone()))).collect();
    voulu.retain(|(n, v)| deja.get(*n).and_then(Value::as_str) != Some(v.as_str()));
    if voulu.is_empty() {
        return Ok(Some(valeurs));
    }
    let mut vus: Vec<&str> = vec![];
    let mut lignes: Vec<(String, String)> = parse(&texte)
        .into_iter()
        .map(|(n, v)| match voulu.iter().find(|(k, _)| *k == n) {
            Some((k, x)) => {
                vus.push(k);
                (n, x.clone())
            }
            None => (n, v),
        })
        .collect();
    for (n, v) in &voulu {
        if !vus.contains(n) {
            lignes.push(((*n).to_string(), v.clone()));
        }
    }
    let sortie = format!("{}\n", lignes.iter().map(|(n, v)| format!("{n}:{v}")).collect::<Vec<_>>().join("\n"));
    tokio::fs::write(file, sortie).await?;
    Ok(Some(valeurs))
}
