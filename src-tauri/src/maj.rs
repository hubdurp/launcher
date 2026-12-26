//! Mises a jour : celle du launcher (installateur signe, `latest.yml` du
//! serveur de distribution) et celle de l'interface a chaud (`ui-update.js`).
//! Portage de `setupUpdates` de `src/main/main.js` et de `src/core/ui-update.js`.
//!
//! Chaine de confiance, inchangee : l'installateur et `latest.yml` vivent sur le
//! meme serveur, dont l'empreinte seule ne prouve rien s'il est pris. Chaque
//! installateur est donc signe hors serveur (Ed25519, cle privee gardee sur le PC
//! de publication) ; une mise a jour dont la signature ne colle pas n'est jamais
//! installee. L'interface est signee par une autre cle, jamais confondue avec celle-la.

use crate::commandes::ctx;
use crate::{etat, journal, net, PRINCIPALE};
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;

type R<T> = Result<T, String>;

const CLE_MAJ: &str = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMl5mLLfLCd0nI/78iNVGqgXSK79u27QWJgJgrBfo+PQ=\n-----END PUBLIC KEY-----";
const FLUX_MAJ: &str = "https://hubdurp.fr/dl/launcher";
/// Une annonce par systeme : les versions ne sortent pas forcement le meme jour.
#[cfg(windows)]
const ANNONCE: &str = "latest.yml";
#[cfg(target_os = "macos")]
const ANNONCE: &str = "latest-mac.yml";
#[cfg(target_os = "linux")]
const ANNONCE: &str = "latest-linux.yml";
/// Seule extension acceptee pour le fichier annonce.
#[cfg(windows)]
const FICHIER_ADMIS: &str = r"^[\w.-]+\.exe$";
#[cfg(target_os = "macos")]
const FICHIER_ADMIS: &str = r"^[\w.-]+\.tar\.gz$";
#[cfg(target_os = "linux")]
const FICHIER_ADMIS: &str = r"^[\w.-]+\.AppImage$";
/// Une version publiee doit arriver dans la soiree, pas le lendemain.
const VERIFIER_TOUTES_LES: u64 = 30;

/// Seulement dans un build de developpement : de quoi eprouver la chaine contre un
/// serveur local et une cle d'essai, sans toucher au flux ni a la cle de production.
fn essai() -> bool {
    cfg!(debug_assertions) && std::env::var("LAUNCHER_TEST_UPDATES").as_deref() == Ok("1")
}

fn flux() -> String {
    if essai() {
        if let Ok(f) = std::env::var("LAUNCHER_FLUX_MAJ") {
            return f;
        }
    }
    FLUX_MAJ.into()
}

fn cle_maj() -> String {
    if essai() {
        if let Ok(k) = std::env::var("LAUNCHER_CLE_MAJ") {
            return k.replace("\\n", "\n");
        }
    }
    CLE_MAJ.into()
}

/// En developpement, seulement sur demande (`isPackaged` sous Electron).
fn actif() -> bool {
    // Hors AppImage (paquet d'une distribution, compilation maison), rien a remplacer.
    #[cfg(target_os = "linux")]
    if crate::linux::appimage().is_none() {
        return false;
    }
    // Ouverte depuis l'image disque : a deplacer dans Applications d'abord.
    #[cfg(target_os = "macos")]
    if crate::mac::application().is_none() {
        return false;
    }
    !cfg!(debug_assertions) || essai()
}

/* ------------------------------------------------------------------ etat */

static ETAT: Mutex<Option<Value>> = Mutex::new(None);
/// Installateur telecharge ET verifie : seul cas ou l'on installe.
static VERIFIEE: AtomicBool = AtomicBool::new(false);
static PRETE: Mutex<Option<Value>> = Mutex::new(None);
static FICHIER_PRET: Mutex<Option<PathBuf>> = Mutex::new(None);
/// Installation demandee par le joueur : lancee a la sortie, avec relance.
static INSTALLER_AVEC_RELANCE: AtomicBool = AtomicBool::new(false);
static REPLANIFIER: Notify = Notify::const_new();

pub fn etat() -> Value {
    ETAT.lock().unwrap().clone().unwrap_or_else(|| json!({ "state": "idle" }))
}

fn set_update(app: &AppHandle, suivant: Value) {
    journal::write("maj", &suivant.to_string());
    *ETAT.lock().unwrap() = Some(suivant.clone());
    let _ = app.emit_to(PRINCIPALE, "update:state", suivant);
}

/// Nouveautes d'une version a venir, telles que publiees dans latest.yml
/// (releaseNotes) : une ligne par nouveaute.
fn notes_de(brut: &str) -> Vec<String> {
    static BALISE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new("<[^>]+>").unwrap());
    BALISE
        .replace_all(brut, "\n")
        .lines()
        .map(|l| l.trim().trim_start_matches(['-', '*', '•']).trim().to_string())
        .filter(|l| !l.is_empty())
        .take(20)
        .collect()
}

/* ---------------------------------------------------------- latest.yml */

struct Derniere {
    version: String,
    fichier: String,
    sha512: String,
    notes: Vec<String>,
}

/// Lecture du `latest.yml` d'electron-builder : version, premier fichier, notes.
fn lire_yml(t: &str) -> Option<Derniere> {
    let (mut version, mut fichier, mut sha512, mut notes) = (None, None, None, String::new());
    let mut dans_fichiers = false;
    let mut dans_notes = false;
    for l in t.lines() {
        if dans_notes {
            if l.starts_with(' ') || l.is_empty() {
                notes.push_str(l.trim_start());
                notes.push('\n');
                continue;
            }
            dans_notes = false;
        }
        let nu = |s: &str| s.trim().trim_matches(['\'', '"']).to_string();
        if let Some(v) = l.strip_prefix("version:") {
            version = Some(nu(v));
        } else if l.starts_with("files:") {
            dans_fichiers = true;
        } else if let Some(v) = l.strip_prefix("releaseNotes:") {
            let v = v.trim();
            if v.starts_with('|') || v.starts_with('>') {
                dans_notes = true;
            } else {
                notes = nu(v);
            }
            dans_fichiers = false;
        } else if dans_fichiers && fichier.is_none() {
            if let Some(v) = l.trim().trim_start_matches("- ").strip_prefix("url:") {
                fichier = Some(nu(v));
            }
        } else if dans_fichiers && fichier.is_some() && sha512.is_none() {
            if let Some(v) = l.trim().strip_prefix("sha512:") {
                sha512 = Some(nu(v));
            }
        } else if !l.starts_with(' ') && !l.starts_with('-') {
            dans_fichiers = false;
        }
    }
    Some(Derniere { version: version?, fichier: fichier?, sha512: sha512?, notes: notes_de(&notes) })
}

fn parties(v: &str) -> Vec<u64> {
    v.split(['-', '+']).next().unwrap_or("").split('.').map(|p| p.parse().unwrap_or(0)).collect()
}

fn plus_recent(a: &str, b: &str) -> bool {
    let (a, b) = (parties(a), parties(b));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

/* ------------------------------------------------------------ signatures */

fn cle_publique(pem: &str) -> R<VerifyingKey> {
    let b64: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
    let der = STANDARD.decode(b64.trim()).map_err(|e| e.to_string())?;
    // SubjectPublicKeyInfo Ed25519 : l'en-tete fixe fait 12 octets, la cle les 32 suivants.
    if der.len() != 44 {
        return Err("cle publique invalide".into());
    }
    let octets: [u8; 32] = der[12..].try_into().unwrap();
    VerifyingKey::from_bytes(&octets).map_err(|e| e.to_string())
}

fn verifier_signature(message: &[u8], signature: &[u8], pem: &str) -> bool {
    let (Ok(cle), Ok(sig)) = (cle_publique(pem), Signature::from_slice(signature)) else { return false };
    cle.verify(message, &sig).is_ok()
}

/// L'installateur : signe hors serveur, sur la version et l'empreinte SHA-512.
async fn verifier_installateur(version: &str, nom: &str, fichier: &Path) -> R<()> {
    if !regex::Regex::new(FICHIER_ADMIS).unwrap().is_match(nom) {
        return Err("installateur inconnu".into());
    }
    let res = net::client().get(format!("{}/{nom}.sig", flux())).header("Cache-Control", "no-store").timeout(Duration::from_secs(15)).send().await.map_err(|e| net::texte_reqwest(&e))?;
    if !res.status().is_success() {
        return Err(format!("signature absente (HTTP {})", res.status().as_u16()));
    }
    let signature = STANDARD.decode(res.text().await.map_err(|e| e.to_string())?.trim()).map_err(|e| e.to_string())?;
    let empreinte = sha512_de(fichier).await.map_err(|e| net::texte_io(&e))?;
    let message = format!("hubrp-maj:{version}:{}", STANDARD.encode(empreinte));
    if verifier_signature(message.as_bytes(), &signature, &cle_maj()) {
        Ok(())
    } else {
        Err("signature invalide".into())
    }
}

async fn sha512_de(f: &Path) -> std::io::Result<Vec<u8>> {
    let f = f.to_path_buf();
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let mut fi = std::fs::File::open(f)?;
        let (mut h, mut buf) = (Sha512::new(), vec![0u8; 1 << 16]);
        loop {
            let n = fi.read(&mut buf)?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
        }
        Ok(h.finalize().to_vec())
    })
    .await
    .map_err(std::io::Error::other)?
}

/* ------------------------------------------------------ mise a jour launcher */

fn dossier_attente() -> PathBuf {
    // Hors du dossier de jeu : le joueur peut deplacer celui-ci pendant qu'une version attend.
    crate::magasin::fichier_store().with_file_name("maj")
}

/// Passe a « downloading » avant de lancer la tache : l'interface lit l'etat
/// aussitot, et deux verifications proches ne telechargent pas deux fois.
fn commencer(app: &AppHandle, d: &Derniere) -> bool {
    static DEBUT: Mutex<()> = Mutex::new(());
    let _g = DEBUT.lock().unwrap();
    if etat()["state"] == "downloading" {
        return false;
    }
    // Le nouvel installateur remplace l'ancien sur le disque : la verification de
    // l'ancien ne vaut plus rien. Sans cela, une fermeture du launcher entre la fin
    // du telechargement et la fin de la verification installerait un fichier non verifie.
    VERIFIEE.store(false, Ordering::SeqCst);
    *PRETE.lock().unwrap() = None;
    set_update(app, json!({ "state": "downloading", "version": d.version, "percent": 0, "notes": d.notes }));
    true
}

/// Telecharge l'installateur, verifie l'empreinte puis la signature. Rend `Ok`
/// aussi quand l'installateur est refuse : l'etat repasse alors a `idle`.
async fn telecharger(app: &AppHandle, d: Derniere) {
    let res = telecharger_fichier(app, &d).await;
    match res {
        Err(e) => {
            journal::write("maj", &format!("echec : {e}"));
            if etat()["state"] == "downloading" {
                let retour = PRETE.lock().unwrap().clone().unwrap_or(json!({ "state": "idle" }));
                set_update(app, retour);
            }
        }
        Ok(fichier) => match verifier_installateur(&d.version, &d.fichier, &fichier).await {
            Err(e) => {
                VERIFIEE.store(false, Ordering::SeqCst);
                journal::write("maj", &format!("version {} refusee : {e}", d.version));
                let _ = tokio::fs::remove_file(&fichier).await;
                set_update(app, json!({ "state": "idle" }));
            }
            Ok(()) => {
                VERIFIEE.store(true, Ordering::SeqCst);
                journal::write("maj", &format!("version {} verifiee", d.version));
                *FICHIER_PRET.lock().unwrap() = Some(fichier);
                let pret = json!({ "state": "ready", "version": d.version, "notes": d.notes });
                *PRETE.lock().unwrap() = Some(pret.clone());
                set_update(app, pret);
            }
        },
    }
}

async fn telecharger_fichier(app: &AppHandle, d: &Derniere) -> R<PathBuf> {
    if !regex::Regex::new(FICHIER_ADMIS).unwrap().is_match(&d.fichier) {
        return Err("nom d'installateur invalide".into());
    }
    let dest = dossier_attente().join(&d.fichier);
    tokio::fs::create_dir_all(dossier_attente()).await.map_err(|e| net::texte_io(&e))?;
    let tmp = dossier_attente().join(format!("{}.part", d.fichier));
    let res = net::client().get(format!("{}/{}", flux(), d.fichier)).send().await.map_err(|e| net::texte_reqwest(&e))?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    let total = res.content_length().unwrap_or(0);
    let mut f = tokio::fs::File::create(&tmp).await.map_err(|e| net::texte_io(&e))?;
    let (mut recu, mut dernier, mut h) = (0u64, -1i64, Sha512::new());
    let mut flot = res.bytes_stream();
    // Une connexion muette laisserait l'etat sur « downloading » jusqu'a la fermeture.
    while let Some(m) = tokio::time::timeout(Duration::from_secs(60), flot.next()).await.map_err(|_| "connexion sans reponse".to_string())? {
        let m = m.map_err(|e| net::texte_reqwest(&e))?;
        h.update(&m);
        f.write_all(&m).await.map_err(|e| net::texte_io(&e))?;
        recu += m.len() as u64;
        if total > 0 {
            let p = (recu * 100 / total) as i64;
            if p != dernier {
                dernier = p;
                let mut e = etat();
                e["percent"] = json!(p);
                set_update(app, e);
            }
        }
    }
    f.flush().await.map_err(|e| net::texte_io(&e))?;
    drop(f);
    if STANDARD.encode(h.finalize()) != d.sha512 {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err("empreinte sha512 differente de latest.yml".into());
    }
    net::replace_file(&tmp, &dest).await.map_err(|e| e.message)?;
    Ok(dest)
}

/// Cherche une version plus recente ; la telecharge en fond. `true` si elle existe.
async fn chercher(app: &AppHandle) -> R<bool> {
    let res = net::client().get(format!("{}/{ANNONCE}", flux())).header("Cache-Control", "no-store").timeout(Duration::from_secs(30)).send().await.map_err(|e| net::texte_reqwest(&e))?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    let d = lire_yml(&res.text().await.map_err(|e| e.to_string())?).ok_or("latest.yml illisible")?;
    let version = ctx(app).version;
    if !plus_recent(&d.version, &version) {
        return Ok(false);
    }
    // Deja prete dans cette version : rien a retelecharger, on garde l'etat.
    let e = etat();
    if e["state"] == "ready" && e["version"] == d.version.as_str() {
        return Ok(true);
    }
    if commencer(app, &d) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { telecharger(&app, d).await });
    }
    Ok(true)
}

/// Verification periodique : seulement au repos ou quand une version est deja prete.
pub fn verifier_en_fond(app: &AppHandle) {
    if !actif() {
        return;
    }
    let s = etat()["state"].clone();
    if s != "idle" && s != "ready" {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = chercher(&app).await {
            journal::write("maj", &format!("echec : {e}"));
        }
    });
}

/// Verification a la demande, depuis les parametres.
pub async fn verifier_demande(app: &AppHandle) -> Value {
    if !actif() {
        return json!({ "state": "dev" });
    }
    if etat()["state"] == "downloading" {
        return etat();
    }
    let dispo = match chercher(app).await {
        Ok(d) => d,
        Err(e) => {
            journal::write("maj", &format!("echec : {e}"));
            false
        }
    };
    if etat()["state"] == "ready" {
        return etat();
    }
    if !dispo {
        return json!({ "state": "latest" });
    }
    etat()
}

/// Une version verifiee attend, et le joueur veut qu'elle s'installe d'elle-meme.
pub fn pret_a_installer(app: &AppHandle) -> bool {
    etat()["state"] == "ready" && VERIFIEE.load(Ordering::SeqCst) && etat::reglages(&ctx(app)).get("autoUpdate") != Some(&Value::Bool(false))
}

/// `update:install` : a la sortie, installateur silencieux puis relance.
pub fn installer(app: &AppHandle) -> R<bool> {
    if etat()["state"] != "ready" || !VERIFIEE.load(Ordering::SeqCst) {
        return Ok(false);
    }
    // Le jeu tourne dans un processus a part, mais le redemarrage le laisserait
    // orphelin de son launcher : on attend qu'il soit ferme.
    if crate::partie::EN_COURS.lock().unwrap().is_some() {
        return Err("Ferme le jeu avant de redémarrer le launcher".into());
    }
    // Fichier retire entre-temps (antivirus, menage) : quitter fermerait le launcher sans le rouvrir.
    if !FICHIER_PRET.lock().unwrap().as_ref().is_some_and(|f| f.exists()) {
        VERIFIEE.store(false, Ordering::SeqCst);
        *PRETE.lock().unwrap() = None;
        set_update(app, json!({ "state": "idle" }));
        verifier_en_fond(app);
        return Err("La mise à jour doit être retéléchargée".into());
    }
    INSTALLER_AVEC_RELANCE.store(true, Ordering::SeqCst);
    let app = app.clone();
    tauri::async_runtime::spawn(async move { crate::zone::quitter(&app) });
    Ok(true)
}

/// Sortie du launcher : lance l'installateur verifie, avec relance si le joueur l'a demande,
/// sinon seulement si « installer a la fermeture » est actif (`autoInstallOnAppQuit`).
pub fn a_la_sortie(app: &AppHandle) {
    let relance = INSTALLER_AVEC_RELANCE.load(Ordering::SeqCst);
    let auto = etat::reglages(&ctx(app)).get("autoUpdate") != Some(&Value::Bool(false));
    if !VERIFIEE.load(Ordering::SeqCst) || etat()["state"] != "ready" || !(relance || auto) {
        return;
    }
    let Some(f) = FICHIER_PRET.lock().unwrap().clone() else { return };
    #[cfg(target_os = "linux")]
    match crate::linux::remplacer(&f, relance) {
        Ok(()) => journal::write("maj", &format!("AppImage remplacee ({})", if relance { "avec relance" } else { "a la fermeture" })),
        Err(e) => journal::write("maj", &format!("AppImage non remplacee : {}", net::texte_io(&e))),
    }
    #[cfg(target_os = "macos")]
    match crate::mac::remplacer(&f, relance) {
        Ok(()) => journal::write("maj", &format!("application remplacee ({})", if relance { "avec relance" } else { "a la fermeture" })),
        Err(e) => journal::write("maj", &format!("application non remplacee : {}", net::texte_io(&e))),
    }
    #[cfg(windows)]
    lancer_installateur(&f, relance);
}

#[cfg(windows)]
fn lancer_installateur(f: &Path, relance: bool) {
    // Silencieux ; `/UPDATE` installe par-dessus sans demander ; `/R` relance l'application.
    let mut c = std::process::Command::new(f);
    c.args(["/S", "/UPDATE"]);
    if relance {
        c.arg("/R");
    }
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP : l'installateur survit a la fermeture du launcher.
        c.creation_flags(0x0000_0008 | 0x0000_0200);
    }
    match c.spawn() {
        Ok(_) => journal::write("maj", &format!("installateur lance ({})", if relance { "avec relance" } else { "a la fermeture" })),
        Err(e) => journal::write("maj", &format!("installateur non lance : {e}")),
    }
}

/// Un launcher reste souvent ouvert toute une soiree : on reverifie a la frequence choisie.
pub fn planifier(app: &AppHandle) {
    if !actif() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        verifier_en_fond(&app);
        loop {
            let minutes = etat::reglages(&ctx(&app)).get("updateEvery").and_then(Value::as_f64).unwrap_or(VERIFIER_TOUTES_LES as f64).clamp(5.0, 60.0);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs((minutes * 60.0) as u64)) => verifier_en_fond(&app),
                _ = REPLANIFIER.notified() => {}
            }
        }
    });
}

pub fn replanifier() {
    REPLANIFIER.notify_one();
}

/* --------------------------------------------------- interface a chaud */

/// Dossier du bundle d'interface verifie, quand il y en a un ; sinon l'interface
/// embarquee dans l'executable est servie.
pub static BUNDLE_UI: Mutex<Option<PathBuf>> = Mutex::new(None);

const DELAI_UI_MS: u64 = 4000;

/// Le dernier bundle valide, a defaut celui embarque : le joueur ne voit jamais d'ecran vide.
pub async fn assurer_ui(racine: &Path, cfg: &Value) {
    let Some(base) = cfg["ui"]["baseUrl"].as_str().filter(|b| !b.is_empty()) else { return };
    let Some(pem) = cfg["ui"]["publicKey"].as_str().filter(|b| !b.is_empty()) else { return };
    // Adresse d'exemple restee dans la configuration : inutile de la chercher a
    // chaque ouverture, la fenetre attendait cet echec avant de s'afficher.
    let hote = url::Url::parse(base).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default();
    if regex::Regex::new(r"(^|\.)example\.[a-z]+$").unwrap().is_match(&hote) {
        return;
    }
    let ui = racine.join("ui");
    let installe = lire_courant(&ui).await;
    let choisi = match telecharger_ui(&ui, base, pem, installe.as_ref()).await {
        Ok(Some(b)) => {
            journal::write("ui", &format!("interface mise a jour (build {b})"));
            Some(b)
        }
        Ok(None) => installe.as_ref().and_then(|i| i["build"].as_i64()),
        Err(e) => {
            journal::write("ui", &format!("interface distante ignoree : {e}"));
            installe.as_ref().and_then(|i| i["build"].as_i64())
        }
    };
    if let Some(b) = choisi {
        let dossier = ui.join(b.to_string());
        if dossier.join("index.html").exists() {
            *BUNDLE_UI.lock().unwrap() = Some(dossier);
        }
    }
}

async fn lire_courant(ui: &Path) -> Option<Value> {
    serde_json::from_slice(&tokio::fs::read(ui.join("current.json")).await.ok()?).ok()
}

async fn telecharger_ui(ui: &Path, base: &str, pem: &str, installe: Option<&Value>) -> R<Option<i64>> {
    let res = net::client().get(format!("{base}/ui-latest.json")).header("Cache-Control", "no-store").timeout(Duration::from_millis(DELAI_UI_MS)).send().await.map_err(|e| net::texte_reqwest(&e))?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    let latest: Value = res.json().await.map_err(|e| e.to_string())?;
    for champ in ["build", "file", "sha256", "signature"] {
        if latest.get(champ).is_none() {
            return Err(format!("champ {champ} manquant"));
        }
    }
    let build = latest["build"].as_f64().filter(|b| b.fract() == 0.0).ok_or("build invalide")? as i64;
    let fichier = latest["file"].as_str().ok_or("nom de fichier invalide")?;
    if fichier.contains(['/', '\\']) {
        return Err("nom de fichier invalide".into());
    }
    let sha = latest["sha256"].as_str().ok_or("sha256 invalide")?;
    // Un bundle plus ancien signe par le passe reste valide : sans ce garde-fou,
    // rejouer une ancienne version permettrait de reintroduire un bug corrige.
    if installe.and_then(|i| i["build"].as_i64()).is_some_and(|i| build <= i) {
        return Ok(None);
    }
    verifier_bundle(build, sha, latest["signature"].as_str().unwrap_or(""), pem)?;

    let zip = ui.join(format!("ui-{build}.zip"));
    let url = url::Url::parse(&format!("{base}/")).and_then(|b| b.join(fichier)).map_err(|e| e.to_string())?;
    let o = net::Options { attendu: net::Attendu { sha256: Some(sha.to_string()), ..Default::default() }, ..Default::default() };
    net::download(url.as_str(), &zip, o).await.map_err(|e| e.message)?;
    // Le hash a deja ete verifie au telechargement, mais le fichier a pu etre
    // remplace entre-temps : on relit avant d'extraire du code executable.
    if net::file_hash(&zip, net::Algo::Sha256).await.map_err(|e| net::texte_io(&e))? != sha {
        return Err("hash du bundle invalide".into());
    }
    let cible = ui.join(build.to_string());
    let _ = tokio::fs::remove_dir_all(&cible).await;
    let (z, c) = (zip.clone(), cible.clone());
    tokio::task::spawn_blocking(move || extraire(&z, &c)).await.map_err(|e| e.to_string())??;
    let _ = tokio::fs::remove_file(&zip).await;
    if !cible.join("index.html").exists() {
        return Err("bundle sans index.html".into());
    }
    tokio::fs::write(ui.join("current.json"), latest.to_string()).await.map_err(|e| net::texte_io(&e))?;
    nettoyer(ui).await;
    Ok(Some(build))
}

/// La signature couvre le numero de build ET le hash : ni substitution, ni retour arriere.
fn verifier_bundle(build: i64, sha256: &str, signature_b64: &str, pem: &str) -> R<()> {
    let sig = STANDARD.decode(signature_b64).map_err(|_| "signature du bundle invalide".to_string())?;
    if verifier_signature(format!("{build}:{sha256}").as_bytes(), &sig, pem) {
        Ok(())
    } else {
        Err("signature du bundle invalide".into())
    }
}

/// Extraction refusant toute entree qui sortirait du dossier cible.
fn extraire(zip: &Path, dest: &Path) -> R<()> {
    let f = std::fs::File::open(zip).map_err(|e| net::texte_io(&e))?;
    let mut z = zip::ZipArchive::new(std::io::BufReader::new(f)).map_err(|e| e.to_string())?;
    for i in 0..z.len() {
        let mut e = z.by_index(i).map_err(|e| e.to_string())?;
        let rel = e.enclosed_name().ok_or("entree hors du dossier cible")?;
        let cible = dest.join(rel);
        if e.is_dir() {
            std::fs::create_dir_all(&cible).map_err(|e| net::texte_io(&e))?;
            continue;
        }
        if let Some(p) = cible.parent() {
            std::fs::create_dir_all(p).map_err(|e| net::texte_io(&e))?;
        }
        let mut sortie = std::fs::File::create(&cible).map_err(|e| net::texte_io(&e))?;
        std::io::copy(&mut e, &mut sortie).map_err(|e| net::texte_io(&e))?;
    }
    Ok(())
}

/// On garde le build precedent : de quoi revenir si le nouveau s'avere casse.
async fn nettoyer(ui: &Path) {
    let Ok(mut rd) = tokio::fs::read_dir(ui).await else { return };
    let mut builds = vec![];
    while let Ok(Some(e)) = rd.next_entry().await {
        if e.file_type().await.is_ok_and(|t| t.is_dir()) {
            if let Ok(n) = e.file_name().to_string_lossy().parse::<u64>() {
                builds.push(n);
            }
        }
    }
    builds.sort_unstable_by(|a, b| b.cmp(a));
    for b in builds.into_iter().skip(2) {
        let _ = tokio::fs::remove_dir_all(ui.join(b.to_string())).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn paire() -> (SigningKey, String) {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let mut der = vec![0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
        der.extend_from_slice(sk.verifying_key().as_bytes());
        (sk, format!("-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----", STANDARD.encode(der)))
    }

    #[test]
    fn cle_de_production_lisible() {
        assert!(cle_publique(CLE_MAJ).is_ok());
    }

    #[test]
    fn signatures() {
        let (sk, pem) = paire();
        let sig = sk.sign(b"12:abc").to_bytes();
        assert!(verifier_bundle(12, "abc", &STANDARD.encode(sig), &pem).is_ok());
        // Ni substitution du hash, ni retour arriere du numero de build.
        assert!(verifier_bundle(12, "abd", &STANDARD.encode(sig), &pem).is_err());
        assert!(verifier_bundle(11, "abc", &STANDARD.encode(sig), &pem).is_err());
        assert!(verifier_bundle(12, "abc", "pas-du-base64!", &pem).is_err());
        // La cle de production ne valide pas une signature d'une autre cle.
        assert!(verifier_bundle(12, "abc", &STANDARD.encode(sig), CLE_MAJ).is_err());
    }

    #[test]
    fn yml() {
        let t = "version: 0.1.59\nfiles:\n  - url: Launcher-HUB-du-RP-0.1.59-setup.exe\n    sha512: AAA==\n    size: 117561043\npath: Launcher-HUB-du-RP-0.1.59-setup.exe\nsha512: AAA==\nreleaseNotes: |\n  - Une pastille.\n  - Les arrivées.\nreleaseDate: '2026-12-16T00:30:23.606Z'\n";
        let d = lire_yml(t).unwrap();
        assert_eq!((d.version.as_str(), d.fichier.as_str(), d.sha512.as_str()), ("0.1.59", "Launcher-HUB-du-RP-0.1.59-setup.exe", "AAA=="));
        assert_eq!(d.notes, vec!["Une pastille.", "Les arrivées."]);
        assert!(plus_recent("0.1.59", "0.1.58") && plus_recent("0.2.0", "0.1.99") && !plus_recent("0.1.58", "0.1.58") && plus_recent("1.0.0", "0.9.9"));
    }

    #[test]
    fn notes() {
        assert_eq!(notes_de("<ul><li>Un</li><li>Deux</li></ul>\n* Trois"), vec!["Un", "Deux", "Trois"]);
    }

    #[test]
    fn extraction_piegee() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("maj-essai-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let zip = dir.join("piege.zip");
        let mut w = zip::ZipWriter::new(std::fs::File::create(&zip).unwrap());
        let o = zip::write::SimpleFileOptions::default();
        w.start_file("../dehors.txt", o).unwrap();
        w.write_all(b"x").unwrap();
        w.finish().unwrap();
        assert!(extraire(&zip, &dir.join("sortie")).is_err());
        assert!(!dir.join("dehors.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
