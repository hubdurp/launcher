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
    // Codes de Windows : sous Linux, les memes nombres veulent dire autre chose.
    let code = match e.raw_os_error().filter(|_| cfg!(windows)) {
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
            // HTTP/1.1 seulement, comme le fetch de Node : en HTTP/2 les dix
            // telechargements partagent UNE connexion par hote. Si elle se fige
            // (point d'acces mobile, NAT), tout se fige a la fois et chaque
            // nouvel essai retombe sur la meme connexion morte ; et la
            // « reconnexion si lent » ne ferait rien, puisqu'aucune nouvelle
            // connexion n'est ouverte.
            .http1_only()
            // Une connexion inactive est jetee avant qu'un NAT ne l'oublie en silence.
            .pool_idle_timeout(Duration::from_secs(10))
            .tcp_keepalive(Duration::from_secs(15))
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
    use std::error::Error;
    // Connexion coupee pendant la reponse : reqwest la range dans « decode »,
    // comme un JSON faux, dont seule la source differe.
    let coupee = e.is_decode() && e.source().is_some_and(|s| !s.is::<serde_json::Error>());
    if e.is_timeout() {
        "timeout".into()
    } else if e.is_connect() || e.is_request() || e.is_body() || coupee {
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
        // Un antivirus peut tenir le fichier : ce refus compte comme un essai rate.
        let r = match tentative(url, &tmp, &meta, &nom, &o, hashed, &mut validator, reconnexions, &mut keep).await {
            Ok(()) => replace_file(&tmp, dest).await,
            e => e,
        };
        match r {
            Ok(()) => {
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
    // Dernier octet recu : garde hors de la boucle, sinon le tic d'une seconde
    // rearmerait le delai a chaque tour et une connexion muette durerait sans fin.
    let mut dernier = tokio::time::Instant::now();
    let mut tic = tokio::time::interval(Duration::from_secs(1));
    tic.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    tic.tick().await;
    let surveiller = reconnexions < SLOW_RECONNECTS;
    loop {
        tokio::select! {
            morceau = tokio::time::timeout_at(dernier + stall, res.chunk()) => {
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
                let pause = en_pause();
                attendre_reprise().await?;
                // Une pause n'est pas une lenteur du reseau : la mesure repart de zero.
                if pause { debut = Instant::now(); fenetre.clear(); }
                prendre(n).await;
                out.write_all(&morceau).await?;
                dernier = tokio::time::Instant::now();
            }
            _ = tic.tick() => {
                // Annulation lue ici aussi : aucun octet n'arrivera peut-etre plus.
                if downloads_cancelled() { attendre_reprise().await?; }
                let t = Instant::now();
                fenetre.retain(|(at, _)| t.duration_since(*at).as_millis() <= SLOW_WINDOW_MS);
                if en_pause() { debut = t; dernier = tokio::time::Instant::now(); fenetre.clear(); continue; }
                if !surveiller { continue; }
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

#[cfg(test)]
mod tests {
    //! Banc HTTP local : chaque requete ouvre sa propre connexion (Connection:
    //! close) et suit le mode prevu pour son rang. Les reglages globaux (pause,
    //! annulation, limite) imposent de jouer ces tests un par un.
    use super::*;
    use sha1::{Digest, Sha1};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    static SERIE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[derive(Clone, Copy)]
    enum Mode {
        Normal,
        /// Ferme la connexion apres n octets.
        Coupe(u64),
        /// n octets par seconde.
        Lent(u64),
        /// Envoie n octets puis ne dit plus rien, connexion ouverte.
        Fige(u64),
        /// Contenu altere.
        Faux,
        Absent,
    }

    struct Banc {
        url: String,
        /// En-tete Range de chaque requete recue, vide sans reprise.
        ranges: Arc<std::sync::Mutex<Vec<String>>>,
    }

    fn donnees(n: usize) -> Arc<Vec<u8>> {
        let mut x: u32 = 0x1234_5678;
        Arc::new((0..n).map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            x as u8
        }).collect())
    }

    fn sha1(d: &[u8]) -> String {
        format!("{:x}", Sha1::digest(d))
    }

    async fn banc(data: Arc<Vec<u8>>, modes: Vec<Mode>) -> Banc {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/f.bin", l.local_addr().unwrap());
        let ranges = Arc::new(std::sync::Mutex::new(vec![]));
        let r2 = ranges.clone();
        tokio::spawn(async move {
            let mut rang = 0;
            loop {
                let (mut s, _) = l.accept().await.unwrap();
                let mode = modes.get(rang).copied().unwrap_or(Mode::Normal);
                rang += 1;
                let data = data.clone();
                let r3 = r2.clone();
                tokio::spawn(async move {
                    let mut tete = vec![];
                    let mut b = [0u8; 1024];
                    while !tete.windows(4).any(|w| w == b"\r\n\r\n") {
                        let n = s.read(&mut b).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        tete.extend_from_slice(&b[..n]);
                    }
                    let tete = String::from_utf8_lossy(&tete).to_lowercase();
                    let range = tete.lines().find_map(|l| l.strip_prefix("range: ")).unwrap_or("").trim().to_string();
                    r3.lock().unwrap().push(range.clone());
                    if let Mode::Absent = mode {
                        let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                        return;
                    }
                    let debut: usize = range.strip_prefix("bytes=").and_then(|r| r.trim_end_matches('-').parse().ok()).unwrap_or(0);
                    let total = data.len();
                    let mut corps = data[debut..].to_vec();
                    if let Mode::Faux = mode {
                        corps[0] ^= 0xff;
                    }
                    let entete = if debut > 0 {
                        format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {debut}-{}/{total}\r\n", total - 1)
                    } else {
                        "HTTP/1.1 200 OK\r\n".to_string()
                    };
                    let entete = format!("{entete}Content-Length: {}\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n", corps.len());
                    if s.write_all(entete.as_bytes()).await.is_err() {
                        return;
                    }
                    match mode {
                        Mode::Coupe(n) => {
                            let _ = s.write_all(&corps[..n as usize]).await;
                        }
                        Mode::Fige(n) => {
                            let _ = s.write_all(&corps[..n as usize]).await;
                            tokio::time::sleep(Duration::from_secs(120)).await;
                        }
                        Mode::Lent(bps) => {
                            let pas = (bps / 10).max(1) as usize;
                            for m in corps.chunks(pas) {
                                if s.write_all(m).await.is_err() {
                                    return;
                                }
                                tokio::time::sleep(Duration::from_millis(100)).await;
                            }
                        }
                        _ => {
                            let _ = s.write_all(&corps).await;
                        }
                    }
                    let _ = s.shutdown().await;
                });
            }
        });
        Banc { url, ranges }
    }

    fn dossier(nom: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("launcher-tauri-essai-net-{}-{nom}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn options(sha: String, retries: u32) -> Options {
        Options { attendu: Attendu { sha1: Some(sha), ..Default::default() }, retries, ..Default::default() }
    }

    fn propre() {
        reset_downloads();
        set_speed_limit(0.0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reprise_apres_coupure() {
        let _s = SERIE.lock().await;
        propre();
        let d = donnees(3 << 20);
        let b = banc(d.clone(), vec![Mode::Coupe(2 << 20)]).await;
        let f = dossier("reprise").join("f.bin");
        assert!(download(&b.url, &f, options(sha1(&d), 2)).await.unwrap());
        assert_eq!(std::fs::read(&f).unwrap(), *d);
        let r = b.ranges.lock().unwrap().clone();
        assert_eq!(r.len(), 2, "{r:?}");
        let depuis: u64 = r[1].strip_prefix("bytes=").unwrap().trim_end_matches('-').parse().unwrap();
        assert!(depuis >= RESUME_MIN, "la seconde requete reprend : {r:?}");
        assert!(!suffixe(&f, ".part").exists());
    }

    /// Debit sous 64 Kio/s pendant 20 s avec plus de 4 Mio restants : nouvelle
    /// connexion, sans entamer les essais (retries a 0).
    #[tokio::test(flavor = "multi_thread")]
    async fn reconnexion_si_lent() {
        let _s = SERIE.lock().await;
        propre();
        let d = donnees(6 << 20);
        let b = banc(d.clone(), vec![Mode::Lent(16 * 1024)]).await;
        let f = dossier("lent").join("f.bin");
        let t = Instant::now();
        assert!(download(&b.url, &f, options(sha1(&d), 0)).await.unwrap());
        let duree = t.elapsed().as_secs_f64();
        assert_eq!(b.ranges.lock().unwrap().len(), 2);
        assert!((19.5..30.0).contains(&duree), "reconnexion apres la fenetre de 20 s : {duree}");
        assert_eq!(std::fs::read(&f).unwrap(), *d);
    }

    /// La limite choisie par le joueur sous 128 Kio/s n'est pas une lenteur : pas de reconnexion.
    #[tokio::test(flavor = "multi_thread")]
    async fn limite_joueur_pas_lenteur() {
        let _s = SERIE.lock().await;
        propre();
        set_speed_limit(100.0 * 1024.0);
        let d = donnees(5 << 20);
        let b = banc(d.clone(), vec![Mode::Lent(48 * 1024)]).await;
        let f = dossier("limite").join("f.bin");
        let fut = download(&b.url, &f, options(sha1(&d), 0));
        // 25 s suffisent a montrer qu'aucune reconnexion n'a eu lieu.
        let _ = tokio::time::timeout(Duration::from_secs(25), fut).await;
        assert_eq!(b.ranges.lock().unwrap().len(), 1);
        propre();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn connexion_figee() {
        let _s = SERIE.lock().await;
        propre();
        assert_eq!(STALL_ABORT_MS, 30_000);
        let d = donnees(200_000);
        let b = banc(d.clone(), vec![Mode::Fige(1000)]).await;
        let f = dossier("fige").join("f.bin");
        let mut o = options(sha1(&d), 1);
        // Plus long que le tic d'une seconde : le delai ne doit pas etre rearme par lui.
        o.stall_ms = 2500;
        let t = Instant::now();
        assert!(download(&b.url, &f, o).await.unwrap());
        assert!(t.elapsed().as_secs() < 10, "la garde de silence a mis {:?}", t.elapsed());
        assert_eq!(b.ranges.lock().unwrap().len(), 2);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn empreinte_fausse_et_404() {
        let _s = SERIE.lock().await;
        propre();
        let d = donnees(50_000);
        let b = banc(d.clone(), vec![Mode::Faux, Mode::Faux]).await;
        let f = dossier("faux").join("f.bin");
        let e = download(&b.url, &f, options(sha1(&d), 1)).await.unwrap_err();
        assert!(e.message.contains("hash sha1 invalide"), "{}", e.message);
        assert!(!f.exists() && !suffixe(&f, ".part").exists());

        let b = banc(d.clone(), vec![Mode::Absent; 5]).await;
        let e = download(&b.url, &f, options(sha1(&d), 4)).await.unwrap_err();
        assert!(e.finale && e.message.contains("HTTP 404"));
        assert_eq!(b.ranges.lock().unwrap().len(), 1, "un 404 ne se retente pas");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn pause_puis_annulation() {
        let _s = SERIE.lock().await;
        propre();
        let d = donnees(3 << 20);
        let b = banc(d.clone(), vec![Mode::Lent(512 * 1024)]).await;
        let f = dossier("pause").join("f.bin");
        let part = suffixe(&f, ".part");
        let url = b.url.clone();
        let f2 = f.clone();
        let sha = sha1(&d);
        let tache = tokio::spawn(async move { download(&url, &f2, options(sha, 2)).await });
        tokio::time::sleep(Duration::from_millis(1200)).await;
        set_paused(true);
        tokio::time::sleep(Duration::from_millis(700)).await;
        let avant = std::fs::metadata(&part).unwrap().len();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let apres = std::fs::metadata(&part).unwrap().len();
        assert!(avant > 0 && avant == apres, "rien n'avance en pause : {avant} -> {apres}");
        set_paused(false);
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert!(std::fs::metadata(&part).unwrap().len() > apres, "la reprise repart");
        cancel_downloads();
        let e = tokio::time::timeout(Duration::from_secs(3), tache).await.unwrap().unwrap().unwrap_err();
        assert!(e.annulee && e.finale);
        assert!(!f.exists());
        propre();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn limite_de_debit() {
        let _s = SERIE.lock().await;
        propre();
        set_speed_limit(512.0 * 1024.0);
        let d = donnees(1536 * 1024);
        let b = banc(d.clone(), vec![]).await;
        let f = dossier("debit").join("f.bin");
        let t = Instant::now();
        assert!(download(&b.url, &f, options(sha1(&d), 0)).await.unwrap());
        let s = t.elapsed().as_secs_f64();
        propre();
        assert!(s >= 1.8, "1,5 Mio a 512 Kio/s : {s}");
    }

    #[tokio::test]
    async fn empreintes() {
        let d = dossier("hash");
        let f = d.join("x");
        std::fs::write(&f, b"abc").unwrap();
        assert_eq!(file_hash(&f, Algo::Sha1).await.unwrap(), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(file_hash(&f, Algo::Sha256).await.unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
