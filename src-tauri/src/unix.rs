//! Ce que Linux et macOS partagent : cle des jetons au trousseau, mesures et
//! ecritures qui passent par les memes appels du systeme.

use base64::{engine::general_purpose::STANDARD, Engine};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

const ID: &str = "fr.hubdurp.launcher";

pub fn maison() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

/* ------------------------------------------------------- cle des jetons */

/// Cle AES-256 des jetons de connexion, gardee par le trousseau de la session
/// (Trousseau de macOS, GNOME Keyring, KWallet). Sans trousseau, elle vit dans un
/// fichier que seul le joueur peut lire. `None` : trousseau connu mais muet, les jetons restent en memoire.
pub fn cle_jetons() -> Option<&'static [u8; 32]> {
    static CLE: OnceLock<Option<[u8; 32]>> = OnceLock::new();
    CLE.get_or_init(|| {
        let dossier = crate::magasin::fichier_store().parent().map(Path::to_path_buf).unwrap_or_default();
        // Un essai isole ne touche jamais au trousseau du joueur.
        let trousseau_permis = std::env::var_os("LAUNCHER_STORE").is_none();
        // Sans signature d'Apple, macOS prend chaque version pour une autre application :
        // il redemanderait le mot de passe du Mac apres chaque mise a jour.
        #[cfg(target_os = "macos")]
        let trousseau_permis = trousseau_permis && option_env!("APPLE_SIGNING_IDENTITY").is_some();
        obtenir_cle(&dossier, trousseau_permis.then_some(trousseau as fn() -> Option<[u8; 32]>))
    })
    .as_ref()
}

fn obtenir_cle(dossier: &Path, trousseau: Option<fn() -> Option<[u8; 32]>>) -> Option<[u8; 32]> {
    let fichier = dossier.join("cle");
    // Pose quand la cle est au trousseau : si celui-ci ne repond pas un jour, en
    // creer une autre rendrait illisibles les comptes deja enregistres.
    let marque = dossier.join("cle.trousseau");
    if let Ok(c) = std::fs::read(&fichier) {
        return c.try_into().ok();
    }
    std::fs::create_dir_all(dossier).ok()?;
    if let Some(c) = trousseau.and_then(|t| t()) {
        let _ = std::fs::write(&marque, b"");
        return Some(c);
    }
    if marque.exists() {
        crate::journal::write("erreur", "trousseau de la session injoignable : comptes illisibles pour cette session");
        return None;
    }
    let c: [u8; 32] = rand::random();
    ecrire_prive(&fichier, &c).ok()?;
    crate::journal::write("info", "aucun trousseau : cle des comptes gardee dans un fichier prive");
    Some(c)
}

fn ecrire_prive(f: &Path, octets: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut o = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(f)?;
    o.write_all(octets)?;
    o.sync_all()
}

/// Lit la cle au trousseau, ou l'y cree. Dans un fil a part : la bibliotheque
/// D-Bus ouvre sa propre boucle, interdite depuis une tache asynchrone. L'attente
/// laisse au joueur le temps de deverrouiller son trousseau.
fn trousseau() -> Option<[u8; 32]> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let lire = || -> Result<[u8; 32], keyring::Error> {
            let e = keyring::Entry::new(ID, "comptes")?;
            let neuve = || -> Result<[u8; 32], keyring::Error> {
                let c: [u8; 32] = rand::random();
                e.set_password(&STANDARD.encode(c))?;
                Ok(c)
            };
            match e.get_password() {
                Ok(t) => STANDARD.decode(t).ok().and_then(|c| c.try_into().ok()).map_or_else(neuve, Ok),
                Err(keyring::Error::NoEntry) => neuve(),
                Err(e) => Err(e),
            }
        };
        let _ = tx.send(lire());
    });
    match rx.recv_timeout(Duration::from_secs(60)) {
        Ok(Ok(c)) => Some(c),
        Ok(Err(e)) => {
            crate::journal::write("info", &format!("trousseau : {e}"));
            None
        }
        Err(_) => None,
    }
}

/* --------------------------------------------------------------- systeme */

pub fn ecrire_si_change(f: &Path, octets: &[u8]) {
    if std::fs::read(f).is_ok_and(|a| a == octets) {
        return;
    }
    let _ = f.parent().map(std::fs::create_dir_all);
    if let Err(e) = std::fs::write(f, octets) {
        crate::journal::write("erreur", &format!("{} : {}", f.display(), crate::net::texte_io(&e)));
    }
}

pub fn espace_libre(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY : chemin termine par zero, structure remplie par l'appel.
    unsafe {
        let mut s: libc::statvfs = std::mem::zeroed();
        (libc::statvfs(c.as_ptr(), &mut s) == 0).then(|| s.f_bavail as u64 * s.f_frsize as u64)
    }
}

/// « 18/12/2026 14:03:05 », a l'heure du joueur.
pub fn date_locale() -> String {
    // SAFETY : la structure est remplie par l'appel ; `localtime_r` ne partage rien entre fils.
    let t = unsafe {
        let s = libc::time(std::ptr::null_mut());
        let mut t: libc::tm = std::mem::zeroed();
        libc::localtime_r(&s, &mut t);
        t
    };
    format!("{:02}/{:02}/{:04} {:02}:{:02}:{:02}", t.tm_mday, t.tm_mon + 1, t.tm_year + 1900, t.tm_hour, t.tm_min, t.tm_sec)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dossier(nom: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("launcher-unix-{nom}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn cle_en_fichier_prive_puis_relue() {
        use std::os::unix::fs::PermissionsExt;
        let d = dossier("cle");
        let c = obtenir_cle(&d, None).unwrap();
        assert_eq!(obtenir_cle(&d, None), Some(c));
        assert_eq!(std::fs::metadata(d.join("cle")).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn trousseau_muet_ne_change_pas_de_cle() {
        let d = dossier("trousseau");
        assert_eq!(obtenir_cle(&d, Some(|| Some([7; 32]))), Some([7; 32]));
        assert_eq!(obtenir_cle(&d, Some(|| None)), None);
        assert!(!d.join("cle").exists());
        assert_eq!(obtenir_cle(&d, Some(|| Some([7; 32]))), Some([7; 32]));
    }

    /// Demande un trousseau deverrouille : a lancer a part, sous dbus et gnome-keyring.
    #[test]
    #[ignore]
    fn trousseau_reel() {
        let c = trousseau().expect("trousseau injoignable");
        assert_eq!(trousseau(), Some(c));
    }

    #[test]
    fn jeton_aller_retour() {
        // Le magasin d'essai evite le trousseau de la machine.
        std::env::set_var("LAUNCHER_STORE", dossier("jeton").join("config.json"));
        let c = crate::secret::chiffrer("jeton-secret").unwrap();
        assert!(c.get("cle").is_some() && !c.to_string().contains("jeton-secret"));
        assert_eq!(crate::secret::dechiffrer(None, Some(&c)).as_deref(), Some("jeton-secret"));
    }
}
