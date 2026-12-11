//! Portage de `src/core/net.js` : telechargements verifies, reprise, gardes de
//! silence et de lenteur, limite de vitesse, pause et annulation.
//!
//! Le comportement est celui d'Electron, constante par constante : il a ete
//! regle sur de vrais incidents (connexion muette, noeud de CDN a 8 Ko/s).

use crate::progress::FichierSuivi;
use serde_json::Value;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

/* -------------------------------------------------------------- erreurs */

/// Erreur reseau, avec ce que la boucle d'essais doit en faire.
#[derive(Debug, Clone)]
pub struct Erreur {
    pub message: String,
    /// Refus ou fichier absent : reessayer ne changera rien.
    pub finale: bool,
    /// Connexion trop lente : remplacee sans entamer les essais.
    pub lente: bool,
    pub annulee: bool,
}

impl Erreur {
    pub fn new(m: impl Into<String>) -> Erreur {
        Erreur { message: m.into(), finale: false, lente: false, annulee: false }
    }
}

impl std::fmt::Display for Erreur {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<std::io::Error> for Erreur {
    fn from(e: std::io::Error) -> Erreur {
        Erreur::new(texte_io(&e))
    }
}

/// Message d'une erreur disque avec son code a la Node (EPERM, ENOSPC...) :
/// le guide des erreurs s'en sert pour conseiller le joueur.
pub fn texte_io(e: &std::io::Error) -> String {
    let code = match e.raw_os_error() {
        Some(5) => "EPERM",
        Some(32) | Some(33) => "EBUSY",
        Some(39) | Some(112) => "ENOSPC",
        _ => match e.kind() {
            std::io::ErrorKind::NotFound => "ENOENT",
            std::io::ErrorKind::PermissionDenied => "EACCES",
            std::io::ErrorKind::StorageFull => "ENOSPC",
            _ => "",
        },
    };
    if code.is_empty() { e.to_string() } else { format!("{code}: {e}") }
}

/* ------------------------------------------------------------- client */

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

pub fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(format!("HubDuRP-Launcher/{} (hubdurp.fr)", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .build()
            .expect("client HTTP")
    })
}

/* -------------------------------------------------------------- hachage */

#[derive(Clone, Copy, PartialEq)]
pub enum Algo {
    Sha1,
    Sha256,
}

/// Hash d'un fichier existant, lu hors du fil asynchrone.
pub async fn file_hash(file: &Path, algo: Algo) -> std::io::Result<String> {
    let file = file.to_path_buf();
    tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let mut f = std::fs::File::open(&file)?;
        let mut buf = vec![0u8; 1 << 16];
        let mut h1 = Sha1::new();
        let mut h2 = Sha256::new();
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            match algo {
                Algo::Sha1 => h1.update(&buf[..n]),
                Algo::Sha256 => h2.update(&buf[..n]),
            }
        }
        Ok(match algo {
            Algo::Sha1 => hex::encode(h1.finalize()),
            Algo::Sha256 => hex::encode(h2.finalize()),
        })
    })
    .await
    .map_err(std::io::Error::other)?
}

pub async fn exists(p: &Path) -> bool {
    tokio::fs::metadata(p).await.is_ok()
}

#[derive(Clone, Copy, PartialEq, Default)]
pub enum Verif {
    #[default]
    Hash,
    /// Existence et taille : pour les fichiers dont le chemin porte deja l'empreinte.
    Taille,
}

#[derive(Clone, Default)]
pub struct Attendu {
    pub sha1: Option<String>,
    pub sha256: Option<String>,
    pub size: Option<u64>,
    pub verify: Verif,
}

/// Le fichier local est-il conforme ? (`isValid`)
pub async fn is_valid(file: &Path, a: &Attendu) -> bool {
    let Ok(st) = tokio::fs::metadata(file).await else { return false };
    if let Some(s) = a.size {
        if st.len() != s {
            return false;
        }
    }
    if a.verify == Verif::Taille {
        return a.size.is_some();
    }
    if let Some(h) = &a.sha1 {
        return file_hash(file, Algo::Sha1).await.ok().as_deref() == Some(h.as_str());
    }
    if let Some(h) = &a.sha256 {
        return file_hash(file, Algo::Sha256).await.ok().as_deref() == Some(h.as_str());
    }
    a.size.is_some()
}

/* ------------------------------------------------------------- metadonnees */

/// JSON d'un service de metadonnees : delai de 15 s, puis un second essai.
pub async fn get_json(url: &str) -> Result<Value, String> {
    let mut derniere = String::new();
    for _ in 0..2 {
        let r = async {
            let res = client().get(url).timeout(Duration::from_secs(15)).send().await.map_err(|e| texte_reqwest(&e))?;
            if !res.status().is_success() {
                return Err(format!("HTTP {} sur {url}", res.status().as_u16()));
            }
            res.json::<Value>().await.map_err(|e| texte_reqwest(&e))
        }
        .await;
        match r {
            Ok(v) => return Ok(v),
            Err(e) => derniere = e,
        }
    }
    let hote = url::Url::parse(url).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default();
    Err(format!("{hote} ne repond pas ({derniere})"))
}

/// Les erreurs de reqwest gardent les mots que le guide reconnait (timeout, network...).
pub fn texte_reqwest(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timeout".into()
    } else if e.is_connect() {
        format!("fetch failed (network : {e})")
    } else {
        e.to_string()
    }
}

/* -------------------------------------------------------- telechargement */

/// En dessous, reprendre ne fait rien gagner : on redemande le fichier entier.
const RESUME_MIN: u64 = 1_048_576;
/// Delai sans aucun octet au-dela duquel une tentative est abandonnee et relancee.
pub const STALL_ABORT_MS: u64 = 30_000;
// Garde de lenteur. Sous SLOW_BPS en moyenne sur SLOW_WINDOW_MS, avec encore
// SLOW_MIN_LEFT a recevoir, la connexion est remplacee. Au plus SLOW_RECONNECTS
// fois par fichier : une connexion vraiment lente doit finir au debit qu'elle a.
const SLOW_BPS: f64 = 64.0 * 1024.0;
const SLOW_WINDOW_MS: u128 = 20_000;
const SLOW_MIN_LEFT: u64 = 4 * 1_048_576;
const SLOW_RECONNECTS: u32 = 3;

#[derive(Clone)]
pub struct Options {
    pub attendu: Attendu,
    pub retries: u32,
    pub headers: Vec<(String, String)>,
    pub track: Option<FichierSuivi>,
    pub stall_ms: u64,
}

impl Default for Options {
    fn default() -> Options {
        Options { attendu: Attendu::default(), retries: 4, headers: vec![], track: None, stall_ms: STALL_ABORT_MS }
    }
}

/// Telecharge vers un .part puis renomme : une coupure de courant ne laisse
/// jamais un fichier tronque que le hash validerait par accident.
/// Rend `false` si le fichier etait deja conforme.
pub async fn download(url: &str, dest: &Path, o: Options) -> Result<bool, Erreur> {
    // La verification allegee ne vaut que pour un fichier deja present : ce qui
    // arrive par le reseau est toujours controle par son empreinte, plus bas.
    attendre_reprise().await?;
    if is_valid(dest, &o.attendu).await {
        return Ok(false);
    }
    if let Some(d) = dest.parent() {
        tokio::fs::create_dir_all(d).await?;
    }
    let tmp = suffixe(dest, ".part");
    let meta = suffixe(dest, ".part.meta");
    // Reprise : sure seulement si l'on peut prouver que le fichier distant est le
    // meme, par son empreinte (controlee a la fin) ou par l'etiquette du serveur
    // (ETag, date) renvoyee dans If-Range. Sans l'une ni l'autre, on repart de zero.
    let hashed = o.attendu.sha1.is_some() || o.attendu.sha256.is_some();
    let mut validator: Option<String> = if hashed { None } else { tokio::fs::read_to_string(&meta).await.ok() };
    let mut derniere = Erreur::new("aucun essai");
    let mut reconnexions = 0u32;
    let mut attempt: i64 = 0;

    while attempt <= o.retries as i64 {
        let mut keep = false;
        let nom = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let r = tentative(url, &tmp, &meta, &nom, &o, hashed, &mut validator, reconnexions, &mut keep).await;
        match r {
            Ok(()) => {
                replace_file(&tmp, dest).await?;
                let _ = tokio::fs::remove_file(&meta).await;
                if let Some(t) = &o.track {
                    t.end();
                }
                return Ok(true);
            }
            Err(e) => {
                if !keep || e.finale {
                    forget(&tmp, &meta).await;
                }
                derniere = e.clone();
                if e.finale {
                    break;
                }
                if e.lente {
                    // Nouvelle connexion tout de suite, sans entamer les essais reserves aux vraies pannes.
                    reconnexions += 1;
                    if let Some(t) = &o.track {
                        t.slow();
                    }
                    continue;
                }
                if attempt < o.retries as i64 {
                    tokio::time::sleep(Duration::from_millis(400 * 2u64.pow(attempt as u32))).await;
                }
            }
        }
        attempt += 1;
    }
    if let Some(t) = &o.track {
        t.end();
    }
    let mut e = Erreur::new(format!("Echec du telechargement de {url} : {}", derniere.message));
    e.annulee = derniere.annulee;
    e.finale = derniere.finale;
    Err(e)
}

fn suffixe(p: &Path, s: &str) -> PathBuf {
    let mut x = p.as_os_str().to_owned();
    x.push(s);
    PathBuf::from(x)
}

async fn forget(tmp: &Path, meta: &Path) {
    let _ = tokio::fs::remove_file(tmp).await;
    let _ = tokio::fs::remove_file(meta).await;
}

#[allow(clippy::too_many_arguments)]
async fn tentative(
    url: &str,
    tmp: &Path,
    meta: &Path,
    nom: &str,
    o: &Options,
    hashed: bool,
    validator: &mut Option<String>,
    reconnexions: u32,
    keep: &mut bool,
) -> Result<(), Erreur> {
    let mut have = if hashed || validator.is_some() { tokio::fs::metadata(tmp).await.map(|m| m.len()).unwrap_or(0) } else { 0 };
    if have < RESUME_MIN || o.attendu.size.is_some_and(|s| have >= s) {
        have = 0;
    }
    let mut req = client().get(url);
    for (k, v) in &o.headers {
        req = req.header(k, v);
    }
    if have > 0 {
        req = req.header("Range", format!("bytes={have}-"));
        if let Some(v) = validator.as_deref() {
            req = req.header("If-Range", v);
        }
    }
    let stall = Duration::from_millis(o.stall_ms);
    // Sans garde, une connexion qui cesse d'envoyer sans se fermer laissait le
    // telechargement attendre sans fin : le delai court des la demande.
    let res = match tokio::time::timeout(stall, req.send()).await {
        Err(_) => return Err(Erreur::new("connexion sans reponse")),
        Ok(Err(e)) => return Err(Erreur::new(texte_reqwest(&e))),
        Ok(Ok(r)) => r,
    };
    let status = res.status().as_u16();
    if status == 416 {
        // Le morceau garde ne correspond plus a rien : on l'oublie et on recommence.
        forget(tmp, meta).await;
        *validator = None;
        return Err(Erreur::new("reprise refusee"));
    }
    if !res.status().is_success() {
        let mut e = Erreur::new(format!("HTTP {status}"));
        e.finale = (400..500).contains(&status) && status != 408 && status != 429;
        return Err(e);
    }

    // 206 : le serveur envoie la suite. 200 : il renvoie tout.
    let entete = |n: &str| res.headers().get(n).and_then(|v| v.to_str().ok()).map(String::from);
    let range = entete("content-range").and_then(|c| {
        let c = c.strip_prefix("bytes ")?;
        let (debut, reste) = c.split_once('-')?;
        let (_, total) = reste.split_once('/')?;
        Some((debut.parse::<u64>().ok()?, total.to_string()))
    });
    let resumed = status == 206 && have > 0 && range.as_ref().is_some_and(|(d, _)| *d == have);
    if status == 206 && !resumed {
        return Err(Erreur::new("reponse partielle inattendue"));
    }
    if !resumed {
        have = 0;
    }
    if !hashed {
        let etag = entete("etag").filter(|e| !e.starts_with("W/"));
        *validator = etag.or_else(|| entete("last-modified"));
        match validator {
            Some(v) => {
                let _ = tokio::fs::write(meta, v.as_bytes()).await;
            }
            None => {
                let _ = tokio::fs::remove_file(meta).await;
            }
        }
    }
    let length: u64 = entete("content-length").and_then(|l| l.parse().ok()).unwrap_or(0);
    let total = match o.attendu.size {
        Some(s) => s,
        None => match (&range, resumed) {
            (Some((_, t)), true) if t != "*" => t.parse().unwrap_or(0),
            _ if length > 0 => have + length,
            _ => 0,
        },
    };
    if let Some(t) = &o.track {
        t.begin(total, have, nom.to_string());
    }
    *keep = hashed || validator.is_some();
    let attendu = total.saturating_sub(have);

    let mut out = if resumed {
        tokio::fs::OpenOptions::new().append(true).open(tmp).await?
    } else {
        tokio::fs::File::create(tmp).await?
    };
    let mut res = res;
    let mut fenetre: Vec<(Instant, u64)> = Vec::new();
    let mut debut = Instant::now();
    let mut recus: u64 = 0;
    let mut tic = tokio::time::interval(Duration::from_secs(1));
    tic.tick().await;
    let surveiller = reconnexions < SLOW_RECONNECTS;
    loop {
        tokio::select! {
            morceau = tokio::time::timeout(stall, res.chunk()) => {
                let morceau = match morceau {
                    Err(_) => return Err(Erreur::new("connexion sans reponse")),
                    Ok(Err(e)) => return Err(Erreur::new(texte_reqwest(&e))),
                    Ok(Ok(None)) => break,
                    Ok(Ok(Some(m))) => m,
                };
                let n = morceau.len() as u64;
                if let Some(t) = &o.track { t.add(n); }
                recus += n;
                fenetre.push((Instant::now(), n));
                // Pause, puis limite de vitesse : la meme file pour tous les telechargements.
                attendre_reprise().await?;
                prendre(n).await;
                out.write_all(&morceau).await?;
            }
            _ = tic.tick(), if surveiller => {
                let t = Instant::now();
                fenetre.retain(|(at, _)| t.duration_since(*at).as_millis() <= SLOW_WINDOW_MS);
                if en_pause() { debut = t; fenetre.clear(); continue; }
                if t.duration_since(debut).as_millis() < SLOW_WINDOW_MS { continue; }
                // Un petit reste finit plus vite tel quel qu'avec une nouvelle connexion.
                if attendu == 0 || attendu.saturating_sub(recus) < SLOW_MIN_LEFT { continue; }
                // La limite choisie par le joueur n'est pas une lenteur du reseau.
                let d = debit();
                if d > 0.0 && d < SLOW_BPS * 2.0 { continue; }
                let octets: u64 = fenetre.iter().map(|(_, b)| b).sum();
                if (octets as f64) / (SLOW_WINDOW_MS as f64 / 1000.0) < SLOW_BPS {
                    let mut e = Erreur::new("connexion trop lente");
                    e.lente = true;
                    return Err(e);
                }
            }
        }
    }
    out.flush().await?;
    drop(out);

    if let Some((h, algo)) = o.attendu.sha1.as_ref().map(|h| (h, Algo::Sha1)).or(o.attendu.sha256.as_ref().map(|h| (h, Algo::Sha256))) {
        let got = file_hash(tmp, algo).await?;
        if &got != h {
            // Un morceau repris a tort donnerait un fichier faux : il ne sert plus.
            *keep = false;
            return Err(Erreur::new(format!("hash {} invalide", if algo == Algo::Sha1 { "sha1" } else { "sha256" })));
        }
    }
    Ok(())
}

/// Windows verrouille les fichiers ouverts : EBUSY/EPERM meritent un nouvel essai.
pub async fn replace_file(tmp: &Path, dest: &Path) -> Result<(), Erreur> {
    let mut i = 0u64;
    loop {
        match tokio::fs::rename(tmp, dest).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                let bloque = e.kind() == std::io::ErrorKind::PermissionDenied || matches!(e.raw_os_error(), Some(5 | 32 | 33));
                if !bloque || i == 5 {
                    return Err(e.into());
                }
                i += 1;
                tokio::time::sleep(Duration::from_millis(250 * i)).await;
            }
        }
    }
}

/// Execute les taches avec une limite, en signalant chaque unite terminee.
/// La premiere erreur arrete tout, comme Promise.all ; les taches en cours sont abandonnees.
pub async fn run_all<T, F>(taches: Vec<F>, limite: usize, mut fini: impl FnMut(usize, usize)) -> Result<Vec<T>, Erreur>
where
    F: std::future::Future<Output = Result<T, Erreur>>,
{
    use futures_util::stream::{self, StreamExt};
    let total = taches.len();
    let mut flux = stream::iter(taches).buffer_unordered(limite.max(1));
    let mut sortie = Vec::with_capacity(total);
    let mut faits = 0;
    while let Some(r) = flux.next().await {
        sortie.push(r?);
        faits += 1;
        fini(faits, total);
    }
    Ok(sortie)
}

/* --------------------------------------------------- limite de vitesse */

// Limite choisie par le joueur, en octets par seconde (0 : aucune). Un seul
// compte pour tous les telechargements en parallele : elle vaut pour le launcher entier.
struct Seau {
    debit: f64,
    credit: f64,
    dernier: Instant,
}
static SEAU: Mutex<Option<Seau>> = Mutex::new(None);

pub fn set_speed_limit(octets_par_seconde: f64) {
    let d = if octets_par_seconde.is_finite() { octets_par_seconde.max(0.0) } else { 0.0 };
    *SEAU.lock().unwrap() = Some(Seau { debit: d, credit: 0.0, dernier: Instant::now() });
}

fn debit() -> f64 {
    SEAU.lock().unwrap().as_ref().map(|s| s.debit).unwrap_or(0.0)
}

async fn prendre(n: u64) {
    let n = n as f64;
    loop {
        let attente = {
            let mut g = SEAU.lock().unwrap();
            let Some(s) = g.as_mut() else { return };
            if s.debit == 0.0 {
                return;
            }
            let now = Instant::now();
            // Une seconde de credit au plus : une pause ne s'accumule pas en rafale.
            s.credit = s.debit.min(s.credit + now.duration_since(s.dernier).as_secs_f64() * s.debit);
            s.dernier = now;
            if s.credit >= n || s.credit >= s.debit {
                s.credit -= n;
                return;
            }
            (1000f64).min(((n - s.credit) / s.debit * 1000.0).ceil())
        };
        tokio::time::sleep(Duration::from_millis(attente as u64)).await;
    }
}

/* ------------------------------------------------- pause et annulation */

// Demandees depuis le tiroir des telechargements, elles valent pour tous les
// telechargements en cours : une installation entiere s'arrete d'un coup.
static PAUSE: AtomicBool = AtomicBool::new(false);
static ANNULE: AtomicBool = AtomicBool::new(false);

pub fn set_paused(v: bool) {
    PAUSE.store(v, Ordering::SeqCst);
}
pub fn cancel_downloads() {
    ANNULE.store(true, Ordering::SeqCst);
}
pub fn reset_downloads() {
    ANNULE.store(false, Ordering::SeqCst);
    PAUSE.store(false, Ordering::SeqCst);
}
pub fn downloads_cancelled() -> bool {
    ANNULE.load(Ordering::SeqCst)
}
pub fn en_pause() -> bool {
    PAUSE.load(Ordering::SeqCst)
}

pub async fn attendre_reprise() -> Result<(), Erreur> {
    while en_pause() && !downloads_cancelled() {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    if downloads_cancelled() {
        let mut e = Erreur::new("Téléchargement annulé");
        e.finale = true;
        e.annulee = true;
        return Err(e);
    }
    Ok(())
}
