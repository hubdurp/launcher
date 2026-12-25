//! Portage de `src/core/mods.js` : mods optionnels du serveur et mods personnels du joueur.
//!
//! Optionnels : listes par le HUB avec le manifeste ; un mod decoche sort du
//! manifeste avant l'installation, et le menage du dossier mods l'enleve.
//! Personnels : ranges dans `mods-perso`, jamais dans `mods`, charges par
//! `fabric.addMods` fichier par fichier ; desactives en `.jar.disabled`.
//! Liste blanche : quand le serveur la tient, un mod personnel n'est charge que
//! si son SHA-256 y figure (un identifiant se recopie, une empreinte non).

use crate::net::{self, Algo};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

pub const PERSO: &str = "mods-perso";
const CHOICES: &str = "mods-choix.json";
const DISABLED: &str = ".disabled";
const MAX_JAR: u64 = 512 * 1024 * 1024;

pub fn perso_dir(instance: &Path) -> PathBuf {
    instance.join(PERSO)
}

/* ------------------------------------------------------- fiche d'un jar */

fn u16le(b: &[u8], i: usize) -> usize {
    u16::from_le_bytes([b[i], b[i + 1]]) as usize
}
fn u32le(b: &[u8], i: usize) -> usize {
    u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) as usize
}

fn lire_a(f: &mut std::fs::File, pos: u64, len: usize) -> std::io::Result<Vec<u8>> {
    f.seek(SeekFrom::Start(pos))?;
    let mut buf = Vec::with_capacity(len);
    f.take(len as u64).read_to_end(&mut buf)?;
    Ok(buf)
}

/// Repertoire central du zip : (fin du repertoire, tampon, nombre d'entrees), sans lire le reste.
fn repertoire(f: &mut std::fs::File, max: usize) -> std::io::Result<Option<(Vec<u8>, usize)>> {
    let size = f.metadata()?.len();
    let tail_len = size.min(65557) as usize;
    let tail = lire_a(f, size - tail_len as u64, tail_len)?;
    if tail.len() < 22 {
        return Ok(None);
    }
    let Some(eocd) = (0..=tail.len() - 22).rev().find(|&i| u32le(&tail, i) == 0x0605_4b50) else { return Ok(None) };
    let count = u16le(&tail, eocd + 10).min(max);
    let dir_size = u32le(&tail, eocd + 12);
    let dir_offset = u32le(&tail, eocd + 16);
    if dir_size > 32 * 1024 * 1024 {
        return Ok(None);
    }
    Ok(Some((lire_a(f, dir_offset as u64, dir_size)?, count)))
}

/// Une entree du zip, sans lire le reste : seul le repertoire central est parcouru.
fn zip_entry(file: &Path, wanted: &str) -> std::io::Result<Option<Vec<u8>>> {
    let mut f = std::fs::File::open(file)?;
    let Some((dir, count)) = repertoire(&mut f, usize::MAX)? else { return Ok(None) };
    let mut p = 0;
    for _ in 0..count {
        if p + 46 > dir.len() || u32le(&dir, p) != 0x0201_4b50 {
            return Ok(None);
        }
        let method = u16le(&dir, p + 10);
        let compressed = u32le(&dir, p + 20);
        let name_len = u16le(&dir, p + 28);
        let extra = u16le(&dir, p + 30);
        let comment = u16le(&dir, p + 32);
        let local = u32le(&dir, p + 42);
        let name = String::from_utf8_lossy(&dir[p + 46..(p + 46 + name_len).min(dir.len())]).into_owned();
        p += 46 + name_len + extra + comment;
        if name != wanted {
            continue;
        }
        if compressed > 4 * 1024 * 1024 {
            return Ok(None);
        }
        let head = lire_a(&mut f, local as u64, 30)?;
        if head.len() < 30 || u32le(&head, 0) != 0x0403_4b50 {
            return Ok(None);
        }
        let data = lire_a(&mut f, (local + 30 + u16le(&head, 26) + u16le(&head, 28)) as u64, compressed)?;
        return Ok(match method {
            0 => Some(data),
            8 => {
                let mut out = Vec::new();
                flate2::read::DeflateDecoder::new(&data[..]).take(4 * 1024 * 1024).read_to_end(&mut out)?;
                Some(out)
            }
            _ => None,
        });
    }
    Ok(None)
}

/// Noms des entrees du zip, ou None si ce n'est pas un zip lisible.
pub fn zip_names(file: &Path, max: usize) -> Option<Vec<String>> {
    let mut f = std::fs::File::open(file).ok()?;
    let (dir, count) = repertoire(&mut f, max).ok()??;
    let mut names = vec![];
    let mut p = 0;
    for _ in 0..count {
        if p + 46 > dir.len() {
            break;
        }
        if u32le(&dir, p) != 0x0201_4b50 {
            return None;
        }
        let name_len = u16le(&dir, p + 28);
        names.push(String::from_utf8_lossy(&dir[p + 46..(p + 46 + name_len).min(dir.len())]).into_owned());
        p += 46 + name_len + u16le(&dir, p + 30) + u16le(&dir, p + 32);
    }
    Some(names)
}

#[derive(Clone, Debug)]
pub struct Info {
    pub id: String,
    pub name: String,
    pub version: Option<String>,
    pub description: String,
    pub provides: Vec<String>,
}

static INFO_CACHE: LazyLock<Mutex<HashMap<String, Option<Info>>>> = LazyLock::new(Default::default);

fn cle_fichier(file: &Path, st: &std::fs::Metadata) -> String {
    format!("{}|{}|{}", file.display(), st.len(), crate::state::mtime_ms(st))
}

/// Fiche Fabric du jar, ou None.
pub fn jar_info(file: &Path) -> Option<Info> {
    let st = std::fs::metadata(file).ok()?;
    let key = cle_fichier(file, &st);
    if let Some(i) = INFO_CACHE.lock().unwrap().get(&key) {
        return i.clone();
    }
    // Illisible pour l'instant (verrouille, en cours de copie) : rien de memorise, on relira.
    let raw = zip_entry(file, "fabric.mod.json").ok()?;
    let info = raw.and_then(|raw| {
        // Certains mods laissent des retours a la ligne bruts dans leurs chaines.
        let texte = String::from_utf8_lossy(&raw).trim_start_matches('\u{FEFF}').to_string();
        static BLANCS: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"[\r\n\t]+").unwrap());
        let json: Value = serde_json::from_str(&BLANCS.replace_all(&texte, " ")).ok()?;
        let id = json["id"].as_str().filter(|s| !s.is_empty())?.to_string();
        let name = json["name"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| id.clone());
        Some(Info {
            name,
            version: json["version"].as_str().map(String::from),
            description: json["description"].as_str().map(|d| d.trim().chars().take(300).collect()).unwrap_or_default(),
            provides: json["provides"].as_array().map(|p| p.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default(),
            id,
        })
    });
    INFO_CACHE.lock().unwrap().insert(key, info.clone());
    info
}

/* ---------------------------------------------------- mods optionnels */

pub fn load_choices(instance: &Path) -> Map<String, Value> {
    std::fs::read(instance.join(CHOICES))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v["optional"].as_object().cloned())
        .unwrap_or_default()
}

pub fn save_choice(instance: &Path, key: &str, enabled: bool) -> std::io::Result<()> {
    let mut c = load_choices(instance);
    c.insert(key.to_string(), Value::Bool(enabled));
    std::fs::create_dir_all(instance)?;
    std::fs::write(instance.join(CHOICES), serde_json::to_string_pretty(&json!({ "optional": c })).unwrap())
}

/// Actif s'il a ete coche, ou si le joueur n'a rien choisi et qu'il l'est par defaut.
pub fn is_on(m: &Value, choices: &Map<String, Value>) -> bool {
    let cle = m["key"].as_str().map(String::from).unwrap_or_else(|| m["key"].to_string());
    match choices.get(&cle) {
        Some(Value::Bool(b)) => *b,
        _ => m["default"] != false,
    }
}

/// Le manifeste moins les mods optionnels que le joueur a desactives.
pub fn apply_choices(files: &Map<String, Value>, mods: &Value, choices: &Map<String, Value>) -> Map<String, Value> {
    let mut out = files.clone();
    for m in mods["optional"].as_array().into_iter().flatten() {
        if let Some(p) = m["path"].as_str() {
            if !is_on(m, choices) {
                out.shift_remove(p);
            }
        }
    }
    out
}

/* ---------------------------------------------------- mods personnels */

#[derive(Clone, Debug, Default)]
pub struct Politique {
    pub allow: bool,
    pub restricted: bool,
    pub sha256: HashSet<String>,
    pub sha1: HashSet<String>,
    pub list: Vec<Value>,
}

/// Ce que le serveur permet, d'apres le bloc `mods` du manifeste. Sans `allowed`, rien n'est filtre.
pub fn custom_policy(m: &Value) -> Politique {
    static SHA256: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new("^[0-9a-f]{64}$").unwrap());
    static SHA1: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new("^[0-9a-f]{40}$").unwrap());
    if m["allowCustom"] != true {
        return Politique::default();
    }
    let Some(liste) = m["allowed"].as_array().filter(|_| m["customFree"] != true) else {
        return Politique { allow: true, ..Default::default() };
    };
    let mut p = Politique { allow: true, restricted: true, ..Default::default() };
    for a in liste {
        let h = a["sha256"].as_str().map(str::to_lowercase).unwrap_or_default();
        if !SHA256.is_match(&h) {
            continue;
        }
        p.sha256.insert(h.clone());
        if let Some(s1) = a["sha1"].as_str().map(str::to_lowercase).filter(|s| SHA1.is_match(s)) {
            p.sha1.insert(s1);
        }
        p.list.push(json!({
            "name": a["name"].as_str().map(|n| n.chars().take(120).collect::<String>()).unwrap_or_else(|| h[..12].to_string()),
            "version": a["version"].as_str().map(|v| v.chars().take(64).collect::<String>()),
        }));
    }
    p.list.sort_by(|x, y| {
        comparer_fr(x["name"].as_str().unwrap_or(""), y["name"].as_str().unwrap_or(""))
            .then_with(|| x["version"].to_string().trim_matches('"').cmp(y["version"].to_string().trim_matches('"')))
    });
    p
}

/// `localeCompare('fr', { sensitivity: 'base' })` pour des noms de mods :
/// sans casse ni accents, puis ordre des points de code.
pub fn comparer_fr(a: &str, b: &str) -> std::cmp::Ordering {
    fn base(s: &str) -> String {
        s.chars()
            .flat_map(char::to_lowercase)
            .map(|c| match c {
                'à' | 'á' | 'â' | 'ä' | 'ã' | 'å' => 'a',
                'ç' => 'c',
                'è' | 'é' | 'ê' | 'ë' => 'e',
                'ì' | 'í' | 'î' | 'ï' => 'i',
                'ñ' => 'n',
                'ò' | 'ó' | 'ô' | 'ö' | 'õ' => 'o',
                'ù' | 'ú' | 'û' | 'ü' => 'u',
                'ÿ' | 'ý' => 'y',
                c => c,
            })
            .collect()
    }
    base(a).cmp(&base(b))
}

fn listed(p: Option<&Politique>, sha: Option<&str>) -> bool {
    match p {
        Some(p) if p.restricted => sha.is_some_and(|s| p.sha256.contains(s)),
        _ => true,
    }
}

static HASH_CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

/// SHA-256 d'un fichier, garde tant que sa taille et sa date ne bougent pas.
async fn sha256_of(file: &Path, st: &std::fs::Metadata) -> Option<String> {
    let key = cle_fichier(file, st);
    if let Some(h) = HASH_CACHE.lock().unwrap().get(&key) {
        return Some(h.clone());
    }
    let h = net::file_hash(file, Algo::Sha256).await.ok()?;
    HASH_CACHE.lock().unwrap().insert(key, h.clone());
    Some(h)
}

fn is_jar(n: &str) -> bool {
    n.to_lowercase().ends_with(".jar")
}
fn is_disabled_jar(n: &str) -> bool {
    n.to_lowercase().ends_with(".jar.disabled")
}

fn lister(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir).map(|r| r.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default()
}

/// Identifiants (et alias `provides`) des mods du modpack installe.
pub fn pack_ids(instance: &Path) -> HashMap<String, String> {
    let mut ids = HashMap::new();
    let dir = instance.join("mods");
    for name in lister(&dir) {
        if !is_jar(&name) {
            continue;
        }
        if let Some(i) = jar_info(&dir.join(&name)) {
            for id in std::iter::once(i.id.clone()).chain(i.provides.iter().cloned()) {
                ids.insert(id, i.name.clone());
            }
        }
    }
    ids
}

/// Mods personnels, actifs ou non, avec ce qui les empecherait de se charger.
pub async fn list_custom(instance: &Path, policy: Option<&Politique>) -> Vec<Value> {
    let dir = perso_dir(instance);
    let pack = pack_ids(instance);
    let mut out = vec![];
    for name in lister(&dir) {
        if !is_jar(&name) && !is_disabled_jar(&name) {
            continue;
        }
        let file = dir.join(&name);
        let Ok(st) = std::fs::metadata(&file) else { continue };
        if !st.is_file() {
            continue;
        }
        let info = jar_info(&file);
        let clash = info.as_ref().and_then(|i| std::iter::once(&i.id).chain(i.provides.iter()).find(|id| pack.contains_key(*id)).cloned());
        let sha = if policy.is_some_and(|p| p.restricted) { sha256_of(&file, &st).await } else { None };
        let probleme = match (&info, &clash) {
            (None, _) => Some("Pas un mod Fabric : il ne sera pas chargé".to_string()),
            (_, Some(c)) => Some(format!("Déjà fourni par le modpack ({}) : il ne sera pas chargé", pack[c])),
            _ if !listed(policy, sha.as_deref()) => Some("Pas dans la liste des mods permis par le serveur : il ne sera pas chargé".to_string()),
            _ => None,
        };
        out.push(json!({
            "file": name,
            "enabled": is_jar(&name),
            "size": st.len(),
            "id": info.as_ref().map(|i| i.id.clone()),
            "name": info.as_ref().map(|i| i.name.clone()).unwrap_or_else(|| strip_disabled(&name)),
            "version": info.as_ref().and_then(|i| i.version.clone()),
            "description": info.as_ref().map(|i| i.description.clone()).unwrap_or_default(),
            "problem": probleme,
        }));
    }
    out.sort_by(|a, b| comparer_fr(a["name"].as_str().unwrap_or(""), b["name"].as_str().unwrap_or("")));
    out
}

fn strip_disabled(n: &str) -> String {
    if n.to_lowercase().ends_with(DISABLED) { n[..n.len() - DISABLED.len()].to_string() } else { n.to_string() }
}

/// Nom de fichier sur, sans dossier ni caractere reserve par Windows.
pub fn safe_name(name: &str) -> Option<String> {
    let base = Path::new(name).file_name()?.to_string_lossy().into_owned();
    let base: String = base.chars().map(|c| if "<>:\"/\\|?*".contains(c) || (c as u32) < 0x20 { '_' } else { c }).collect();
    let base = base.trim().to_string();
    if base.is_empty() || base.chars().all(|c| c == '.') { None } else { Some(base) }
}

fn refus(name: &str, reason: &str) -> Value {
    json!({ "name": name, "reason": reason })
}

/// Copie des jars choisis : un mod deja present est remplace (mise a jour) ; un mod que le modpack fournit est refuse.
pub async fn add_custom(instance: &Path, sources: &[PathBuf], policy: Option<&Politique>) -> std::io::Result<Value> {
    let dir = perso_dir(instance);
    std::fs::create_dir_all(&dir)?;
    let pack = pack_ids(instance);
    let mut mine: Vec<(String, Option<String>, bool)> =
        list_custom(instance, None).await.into_iter().map(|m| (m["file"].as_str().unwrap_or("").to_string(), m["id"].as_str().map(String::from), m["enabled"] == true)).collect();
    let mut added = vec![];
    let mut refused = vec![];
    for src in sources {
        let label = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let name = safe_name(&label);
        let st = std::fs::metadata(src).ok();
        let (Some(name), Some(st)) = (name.filter(|n| is_jar(n)), st.filter(|s| s.is_file())) else {
            refused.push(refus(&label, "ce n’est pas un fichier .jar"));
            continue;
        };
        if st.len() > MAX_JAR {
            refused.push(refus(&label, "fichier trop lourd"));
            continue;
        }
        let Some(info) = jar_info(src) else {
            refused.push(refus(&label, "ce n’est pas un mod Fabric"));
            continue;
        };
        if let Some(c) = std::iter::once(&info.id).chain(info.provides.iter()).find(|id| pack.contains_key(*id)) {
            refused.push(refus(&info.name, &format!("déjà fourni par le modpack ({})", pack[c])));
            continue;
        }
        if policy.is_some_and(|p| p.restricted) && !listed(policy, sha256_of(src, &st).await.as_deref()) {
            let n = match &info.version {
                Some(v) => format!("{} {v}", info.name),
                None => info.name.clone(),
            };
            refused.push(refus(&n, "cette version n’est pas dans la liste des mods permis par le serveur"));
            continue;
        }
        // Meme mod deja la, sous un autre nom : c'est une mise a jour, l'ancien part.
        let old = mine.iter().find(|m| m.1.as_deref() == Some(info.id.as_str())).cloned();
        let target = dir.join(if old.as_ref().is_some_and(|o| !o.2) { format!("{name}{DISABLED}") } else { name });
        if std::path::absolute(src).ok() != std::path::absolute(&target).ok() {
            std::fs::copy(src, &target)?;
        }
        if let Some(o) = &old {
            if dir.join(&o.0) != target {
                let _ = std::fs::remove_file(dir.join(&o.0));
            }
        }
        added.push(json!({ "name": info.name, "updated": old.is_some() }));
        mine.push((target.file_name().unwrap().to_string_lossy().into_owned(), Some(info.id.clone()), old.as_ref().map_or(true, |o| o.2)));
    }
    Ok(json!({ "added": added, "refused": refused }))
}

/// Un fichier de la liste, jamais un chemin venu d'ailleurs.
pub fn custom_file(instance: &Path, file: &str) -> Result<PathBuf, String> {
    let list = lister(&perso_dir(instance));
    if !list.iter().any(|f| f == file) || (!is_jar(file) && !is_disabled_jar(file)) {
        return Err("Mod introuvable".into());
    }
    Ok(perso_dir(instance).join(file))
}

pub fn set_custom(instance: &Path, file: &str, enabled: bool) -> Result<String, String> {
    let from = custom_file(instance, file)?;
    let s = from.to_string_lossy().into_owned();
    let to = if enabled {
        PathBuf::from(if s.to_lowercase().ends_with(DISABLED) { s[..s.len() - DISABLED.len()].to_string() } else { s })
    } else if is_jar(file) {
        PathBuf::from(format!("{s}{DISABLED}"))
    } else {
        from.clone()
    };
    if to != from {
        std::fs::rename(&from, &to).map_err(|e| net::texte_io(&e))?;
    }
    Ok(to.file_name().unwrap().to_string_lossy().into_owned())
}

/// Mods personnels a charger : les actifs, moins ceux que le modpack fournit deja.
pub async fn launch_list(instance: &Path, policy: Option<&Politique>) -> (Vec<PathBuf>, Vec<String>) {
    let mut jars = vec![];
    let mut skipped = vec![];
    if policy.is_some_and(|p| !p.allow) {
        return (jars, skipped);
    }
    for m in list_custom(instance, policy).await {
        if m["enabled"] != true {
            continue;
        }
        if let Some(p) = m["problem"].as_str() {
            skipped.push(format!("{} ({p})", m["name"].as_str().unwrap_or("")));
            continue;
        }
        jars.push(perso_dir(instance).join(m["file"].as_str().unwrap_or("")));
    }
    (jars, skipped)
}
