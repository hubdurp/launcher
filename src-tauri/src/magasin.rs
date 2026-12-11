//! Lecture des reglages et de l'etat de la version Electron, sans jamais les ecrire.
//!
//! Les deux versions tournent cote a cote pendant la migration : celle-ci doit
//! voir les memes comptes, instances et reglages, et ne rien changer sous les
//! pieds de celle qui sert aux joueurs. Aucune fonction de ce module n'ecrit.

use serde_json::Value;
use std::path::{Path, PathBuf};

/// Configuration embarquee, la meme que celle d'Electron (`config/pack.json`).
pub static PACK: &str = include_str!("../../config/pack.json");
/// Notes de version du launcher, source unique partagee avec Electron.
pub static NOUVEAUTES: &str = include_str!("../../src/nouveautes.json");

/// Nom du dossier de donnees de la version installee, repris d'Electron (APP_ID).
const APP_ID: &str = ".launcher-hub-du-rp";

pub fn appdata() -> PathBuf {
    std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_default()
}

/// Dossier « userData » d'Electron : %APPDATA%\launcher, nom interne du paquet.
///
/// On ne le deplace jamais et on ne le change pas : la cle qui chiffre les
/// jetons y est rangee (voir secret.rs), et la version Electron y lit ses comptes.
pub fn user_data() -> PathBuf {
    appdata().join("launcher")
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

impl Store {
    pub fn lire() -> Store {
        let v = std::fs::read(fichier_store())
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| Value::Object(Default::default()));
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

/// Une seule ecriture a la fois dans ce processus. Electron relit le fichier a
/// chaque acces (conf) et ecrit par renommage atomique : chacun voit donc
/// toujours un fichier entier, et la fenetre de course entre les deux
/// processus se limite a la duree d'une lecture-modification-ecriture.
static ECRITURE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Lecture, modification et ecriture atomique du store, au format d'electron-store
/// (JSON indente par tabulations, ordre des cles garde).
pub fn modifier(f: impl FnOnce(&mut serde_json::Map<String, Value>)) -> std::io::Result<()> {
    let _verrou = ECRITURE.lock().unwrap_or_else(|e| e.into_inner());
    let chemin = fichier_store();
    let mut racine = match Store::lire().0 {
        Value::Object(m) => m,
        _ => Default::default(),
    };
    f(&mut racine);
    let mut texte = Vec::new();
    let mut ser = serde_json::Serializer::with_formatter(&mut texte, serde_json::ser::PrettyFormatter::with_indent(b"\t"));
    serde::Serialize::serialize(&Value::Object(racine), &mut ser).map_err(std::io::Error::other)?;
    if let Some(dossier) = chemin.parent() {
        std::fs::create_dir_all(dossier)?;
    }
    let tmp = chemin.with_extension(format!("json.tauri-{}", std::process::id()));
    std::fs::write(&tmp, &texte)?;
    // Renommage par-dessus l'ancien : jamais de fichier a moitie ecrit, qu'electron-store prendrait pour corrompu.
    let mut essai = 0;
    loop {
        match std::fs::rename(&tmp, &chemin) {
            Ok(()) => return Ok(()),
            Err(e) if essai < 5 => {
                essai += 1;
                let _ = e;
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
