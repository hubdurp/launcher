//! Reglages, comptes et etat du launcher, repris de la version Electron.
//!
//! Le store d'Electron (`config.json`) n'est que lu : ce que Tauri change va
//! dans `config-tauri.json`, a cote. Seule exception, `oublier_electron` : une
//! deconnexion ne doit pas laisser les anciens jetons sur le disque.

use serde_json::Value;
use std::path::{Path, PathBuf};

/// Configuration embarquee, la meme que celle d'Electron (`config/pack.json`).
pub static PACK: &str = include_str!("../../config/pack.json");
/// Notes de version du launcher, source unique partagee avec Electron.
pub static NOUVEAUTES: &str = include_str!("../../src/nouveautes.json");

/// Nom du dossier de donnees de la version installee, repris d'Electron (APP_ID).
#[cfg(windows)]
pub const APP_ID: &str = ".launcher-hub-du-rp";
/// Le dossier parent (~/.local/share, ~/Library) est deja cache.
#[cfg(unix)]
pub const APP_ID: &str = "launcher-hub-du-rp";

#[cfg(target_os = "linux")]
pub fn appdata() -> PathBuf {
    crate::linux::donnees()
}

#[cfg(target_os = "macos")]
pub fn appdata() -> PathBuf {
    crate::mac::donnees()
}

#[cfg(windows)]
pub fn appdata() -> PathBuf {
    std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_default()
}

/// Dossier « userData » d'Electron : %APPDATA%\launcher, nom interne du paquet.
///
/// On ne le deplace jamais et on ne le change pas : la cle qui chiffre les
/// jetons y est rangee (voir secret.rs), et la version Electron y lit ses comptes.
#[cfg(windows)]
pub fn user_data() -> PathBuf {
    appdata().join("launcher")
}

/// Aucune version Electron n'a existe sous Linux ni macOS : l'emplacement habituel des reglages.
#[cfg(target_os = "linux")]
pub fn user_data() -> PathBuf {
    crate::linux::reglages()
}

#[cfg(target_os = "macos")]
pub fn user_data() -> PathBuf {
    crate::mac::reglages()
}

/// Fichier d'electron-store de la version installee. `LAUNCHER_STORE` permet de
/// pointer sur une copie pour les essais, sans toucher aux comptes du joueur.
pub fn fichier_store() -> PathBuf {
    std::env::var_os("LAUNCHER_STORE")
        .map(PathBuf::from)
        .unwrap_or_else(|| user_data().join("config.json"))
}

/// Instantane du store. Relu a chaque commande : la version Electron peut
/// l'avoir modifie entre-temps, et garder une copie en memoire montrerait un
/// etat perime.
pub struct Store(Value);

/// Ce que la version Tauri a ecrit, a cote du store d'Electron et jamais dedans :
/// les deux versions cohabitent, et Electron doit retrouver son fichier intact.
/// Le contenu est un JSON Merge Patch (RFC 7386) : seules les differences, et
/// `null` pour une cle retiree.
pub fn fichier_tauri() -> PathBuf {
    fichier_store().with_file_name("config-tauri.json")
}

enum Lu {
    Objet(Value),
    Absent,
    /// Contenu qui n'est pas un objet JSON : coupure de courant, disque abime.
    Abime,
}

/// Un fichier absent n'est pas un fichier illisible : prendre un verrou passager
/// (antivirus, sauvegarde) pour un store vide ferait reecrire le tout sans les
/// comptes. On reessaie, puis on rend l'erreur a l'appelant.
fn lire_objet(chemin: &Path) -> std::io::Result<Lu> {
    let mut essai = 0;
    loop {
        match std::fs::read(chemin) {
            Ok(b) => {
                return Ok(match serde_json::from_slice::<Value>(&b) {
                    Ok(v) if v.is_object() => Lu::Objet(v),
                    _ => Lu::Abime,
                })
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Lu::Absent),
            Err(_) if essai < 5 => {
                essai += 1;
                std::thread::sleep(std::time::Duration::from_millis(40 * essai));
            }
            Err(e) => return Err(e),
        }
    }
}

fn copie_de_secours(chemin: &Path) -> PathBuf {
    chemin.with_extension("json.bak")
}

/// Le store d'Electron et le patch de Tauri, lus une seule fois chacun.
fn lire_paire() -> std::io::Result<(Value, Value)> {
    let vide = || Value::Object(Default::default());
    // Un store d'Electron abime vaut vide, comme electron-store le decide lui-meme.
    let electron = match lire_objet(&fichier_store())? {
        Lu::Objet(v) => v,
        _ => vide(),
    };
    let chemin = fichier_tauri();
    let tauri = match lire_objet(&chemin)? {
        Lu::Objet(v) => v,
        Lu::Absent => vide(),
        Lu::Abime => match lire_objet(&copie_de_secours(&chemin))? {
            Lu::Objet(v) => v,
            _ => vide(),
        },
    };
    Ok((electron, tauri))
}

/// Derniere paire lue correctement : ce que montre le launcher tant qu'un
/// fichier reste verrouille, plutot qu'un joueur deconnecte sans raison.
static DERNIERE: std::sync::Mutex<Option<(Value, Value)>> = std::sync::Mutex::new(None);

/// Applique un Merge Patch : les objets se fusionnent, `null` retire, le reste remplace.
fn appliquer(cible: &mut Value, patch: &Value) {
    let Value::Object(p) = patch else {
        *cible = patch.clone();
        return;
    };
    if !cible.is_object() {
        *cible = Value::Object(Default::default());
    }
    let c = cible.as_object_mut().unwrap();
    for (k, v) in p {
        if v.is_null() {
            c.shift_remove(k);
        } else {
            appliquer(c.entry(k.clone()).or_insert(Value::Null), v);
        }
    }
}

/// Patch minimal qui mene de `avant` a `apres`.
fn ecart(avant: &Value, apres: &Value) -> Option<Value> {
    match (avant, apres) {
        (Value::Object(a), Value::Object(b)) => {
            let mut p = serde_json::Map::new();
            for (k, v) in b {
                match a.get(k) {
                    Some(av) => {
                        if let Some(d) = ecart(av, v) {
                            p.insert(k.clone(), d);
                        }
                    }
                    None => {
                        p.insert(k.clone(), v.clone());
                    }
                }
            }
            for k in a.keys().filter(|k| !b.contains_key(*k)) {
                p.insert(k.clone(), Value::Null);
            }
            (!p.is_empty()).then_some(Value::Object(p))
        }
        // Un objet remplace par autre chose : le patch doit d'abord l'effacer, ce
        // qu'un Merge Patch ne sait pas dire en une fois ; cas absent du store.
        _ if avant == apres => None,
        _ => Some(apres.clone()),
    }
}

impl Store {
    pub fn lire() -> Store {
        let mut derniere = DERNIERE.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(p) = lire_paire() {
            *derniere = Some(p);
        }
        let Some((mut v, patch)) = derniere.clone() else { return Store(Value::Object(Default::default())) };
        appliquer(&mut v, &patch);
        Store(v)
    }

    /// Meme semantique que `store.get('a.b.c')` : chemin pointe dans des objets imbriques.
    pub fn get(&self, cle: &str) -> Option<&Value> {
        let mut v = &self.0;
        for part in cle.split('.') {
            v = v.as_object()?.get(part)?;
        }
        Some(v)
    }

    pub fn str(&self, cle: &str) -> Option<&str> {
        self.get(cle).and_then(Value::as_str)
    }
}

/* ------------------------------------------------------------- ecriture */

/// Une seule ecriture a la fois dans ce processus.
static ECRITURE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Lecture, modification et ecriture atomique de ce que Tauri a change, au
/// format d'electron-store (JSON indente par tabulations, ordre des cles garde).
/// Le store d'Electron n'est que lu. Un fichier illisible fait echouer
/// l'ecriture : mieux vaut un reglage perdu que les comptes.
pub fn modifier(f: impl FnOnce(&mut serde_json::Map<String, Value>)) -> std::io::Result<()> {
    let _verrou = ECRITURE.lock().unwrap_or_else(|e| e.into_inner());
    let (electron, patch) = lire_paire()?;
    let mut vue = electron.clone();
    appliquer(&mut vue, &patch);
    f(vue.as_object_mut().expect("objet"));
    let patch = ecart(&electron, &vue).unwrap_or_else(|| Value::Object(Default::default()));
    let chemin = fichier_tauri();
    match lire_objet(&chemin)? {
        // La version precedente, valide, sert de secours si celle-ci s'abime.
        Lu::Objet(_) => {
            let _ = std::fs::copy(&chemin, copie_de_secours(&chemin));
        }
        // Garde de cote : le contenu peut encore se recuperer a la main.
        Lu::Abime => {
            let _ = std::fs::copy(&chemin, chemin.with_extension("json.abime"));
        }
        Lu::Absent => {}
    }
    ecrire_json(&chemin, &patch)
}

/// Ecriture atomique, au format d'electron-store.
fn ecrire_json(chemin: &Path, valeur: &Value) -> std::io::Result<()> {
    use std::io::Write;
    let mut texte = Vec::new();
    let mut ser = serde_json::Serializer::with_formatter(&mut texte, serde_json::ser::PrettyFormatter::with_indent(b"\t"));
    serde::Serialize::serialize(valeur, &mut ser).map_err(std::io::Error::other)?;
    if let Some(dossier) = chemin.parent() {
        std::fs::create_dir_all(dossier)?;
    }
    let tmp = chemin.with_extension(format!("json.tmp-{}", std::process::id()));
    {
        // Force sur le disque avant le renommage : sans cela, une coupure de
        // courant laisse un fichier renomme mais vide.
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&texte)?;
        f.sync_all()?;
    }
    // Renommage par-dessus l'ancien : jamais de fichier a moitie ecrit.
    let mut essai = 0;
    loop {
        match std::fs::rename(&tmp, chemin) {
            Ok(()) => return Ok(()),
            Err(_) if essai < 5 => {
                essai += 1;
                std::thread::sleep(std::time::Duration::from_millis(50 * essai));
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(e);
            }
        }
    }
}

/// `store.set('a.b', v)` : cree les objets intermediaires, comme dot-prop.
pub fn set(cle: &str, valeur: Value) -> std::io::Result<()> {
    modifier(|m| {
        let parts: Vec<&str> = cle.split('.').collect();
        let mut o = m;
        for p in &parts[..parts.len() - 1] {
            let e = o.entry((*p).to_string()).or_insert_with(|| Value::Object(Default::default()));
            if !e.is_object() {
                *e = Value::Object(Default::default());
            }
            o = e.as_object_mut().unwrap();
        }
        o.insert(parts[parts.len() - 1].to_string(), valeur);
    })
}

/// `store.delete('a.b')`.
pub fn delete(cle: &str) -> std::io::Result<()> {
    modifier(|m| {
        let parts: Vec<&str> = cle.split('.').collect();
        let mut o = m;
        for p in &parts[..parts.len() - 1] {
            match o.get_mut(*p).and_then(Value::as_object_mut) {
                Some(n) => o = n,
                None => return,
            }
        }
        o.shift_remove(parts[parts.len() - 1]);
    })
}

/// Retire des jetons du store d'Electron apres une deconnexion (`None`) ou le
/// retrait d'un compte. Ne fait rien tant qu'Electron est installe : son
/// fichier lui appartient encore.
pub fn oublier_electron(uuid: Option<&str>) {
    let ancien = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default().join(r"Programs\launcher\Uninstall Launcher - Hub du RP.exe");
    if ancien.exists() {
        return;
    }
    let _verrou = ECRITURE.lock().unwrap_or_else(|e| e.into_inner());
    let chemin = fichier_store();
    let Ok(Lu::Objet(mut v)) = lire_objet(&chemin) else { return };
    if retirer_jetons(v.as_object_mut().expect("objet"), uuid) {
        let _ = ecrire_json(&chemin, &v);
    }
}

fn retirer_jetons(m: &mut serde_json::Map<String, Value>, uuid: Option<&str>) -> bool {
    match uuid {
        None => ["accounts", "activeAccount", "hubToken", "hubProfile"].iter().fold(false, |c, k| m.shift_remove(*k).is_some() || c),
        Some(u) => {
            let Some(l) = m.get_mut("accounts").and_then(Value::as_array_mut) else { return false };
            let avant = l.len();
            l.retain(|a| a["uuid"] != u);
            l.len() != avant
        }
    }
}

pub fn pack() -> Value {
    serde_json::from_str(PACK).expect("config/pack.json illisible")
}

/// Racine des donnees de jeu, comme `rootDir(APP_ID)` + le choix `dataDir` du
/// joueur. Un disque debranche retombe sur le dossier par defaut, comme Electron.
pub fn racine(store: &Store) -> (PathBuf, bool) {
    if let Some(d) = std::env::var_os("LAUNCHER_DATA_DIR") {
        return (PathBuf::from(d), false);
    }
    if let Some(d) = store.str("dataDir") {
        if !d.is_empty() && Path::new(d).exists() {
            return (PathBuf::from(d), false);
        }
    }
    (appdata().join(APP_ID), true)
}

/* ------------------------------------------------ semantique de JavaScript */

/// `Number(v)` de JavaScript, pour borner les reglages exactement comme avant.
pub fn nombre(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { 0.0 } else { t.parse().unwrap_or(f64::NAN) }
        }
        Some(_) => f64::NAN,
    }
}

/// `Number(v) || defaut` : 0 et NaN sont faux en JavaScript.
pub fn nombre_ou(v: Option<&Value>, defaut: f64) -> f64 {
    let n = nombre(v);
    if n == 0.0 || n.is_nan() { defaut } else { n }
}

/// `Math.round`, qui arrondit les demis vers le haut (et non loin de zero).
pub fn arrondi(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// Valeur « vraie » au sens de JavaScript.
pub fn vrai(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// Un nombre JSON : entier quand il l'est, pour que l'interface recoive `10` et non `10.0`.
pub fn num(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() < 9.0e15 {
        Value::from(x as i64)
    } else {
        serde_json::Number::from_f64(x).map(Value::Number).unwrap_or(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn patch() {
        let electron = json!({ "a": 1, "installed": { "x": true }, "hubToken": "t", "ram": { "min": 2, "max": 6 } });
        let mut vue = electron.clone();
        let m = vue.as_object_mut().unwrap();
        m["installed"]["y"] = json!(true);
        m.shift_remove("hubToken");
        m["ram"]["max"] = json!(8);
        m.insert("nouveau".into(), json!([1, 2]));
        let p = ecart(&electron, &vue).unwrap();
        assert_eq!(p, json!({ "installed": { "y": true }, "ram": { "max": 8 }, "nouveau": [1, 2], "hubToken": null }));
        let mut relu = electron.clone();
        appliquer(&mut relu, &p);
        assert_eq!(relu, vue);
        assert_eq!(ecart(&electron, &electron), None);
    }

    /// Un seul essai pour tout ce qui passe par LAUNCHER_STORE : la variable est
    /// partagee par le processus de test.
    #[test]
    fn rien_ne_s_efface() {
        let d = std::env::temp_dir().join(format!("magasin-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::env::set_var("LAUNCHER_STORE", d.join("config.json"));
        std::fs::write(d.join("config.json"), r#"{"accounts":[{"uuid":"a"},{"uuid":"b"}],"hubToken":{"enc":"x"},"ram":{"max":6}}"#).unwrap();
        set("instance", json!("s1")).unwrap();
        set("ram.max", json!(8)).unwrap();
        // Patch abime : la copie de secours prend le relais, l'ecriture suivante n'efface rien.
        std::fs::write(d.join("config-tauri.json"), [0u8; 40]).unwrap();
        assert_eq!(Store::lire().str("instance"), Some("s1"));
        set("theme", json!("nuit")).unwrap();
        assert_eq!(Store::lire().str("instance"), Some("s1"));
        assert_eq!(Store::lire().get("accounts").unwrap().as_array().unwrap().len(), 2);
        assert!(d.join("config-tauri.json.abime").exists() || d.join("config-tauri.json").with_extension("json.abime").exists());
        // Fichier illisible (un dossier a sa place) : l'ecriture echoue, la vue reste la derniere bonne.
        let patch = std::fs::read(d.join("config-tauri.json")).unwrap();
        std::fs::remove_file(d.join("config-tauri.json")).unwrap();
        std::fs::create_dir(d.join("config-tauri.json")).unwrap();
        assert!(set("instance", json!("s2")).is_err());
        assert_eq!(Store::lire().str("theme"), Some("nuit"));
        std::fs::remove_dir(d.join("config-tauri.json")).unwrap();
        std::fs::write(d.join("config-tauri.json"), patch).unwrap();
        // Jetons d'Electron retires, le reste garde.
        let mut m = json!({ "accounts": [{ "uuid": "a" }, { "uuid": "b" }], "hubToken": 1, "ram": 2 });
        assert!(retirer_jetons(m.as_object_mut().unwrap(), Some("a")));
        assert_eq!(m["accounts"], json!([{ "uuid": "b" }]));
        assert!(retirer_jetons(m.as_object_mut().unwrap(), None));
        assert_eq!(m, json!({ "ram": 2 }));
        std::env::remove_var("LAUNCHER_STORE");
        let _ = std::fs::remove_dir_all(&d);
    }
}
