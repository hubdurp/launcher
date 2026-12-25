//! Ce que Linux demande en plus : environnement de l'AppImage, cle des jetons,
//! entree de menu, demarrage de session, mesures lues dans /proc.
//!
//! Le launcher n'est distribue qu'en AppImage : un seul fichier, qui marche sur
//! toutes les distributions et se met a jour sans droits d'administrateur.

use base64::{engine::general_purpose::STANDARD, Engine};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

const ID: &str = "fr.hubdurp.launcher";
const DOSSIER: &str = "launcher-hub-du-rp";
static ICONE: &[u8] = include_bytes!("../../build/icon-linux.png");

/* ------------------------------------------------------------- dossiers */

fn xdg(variable: &str, defaut: &str) -> PathBuf {
    // La norme XDG veut un chemin absolu : le reste est ignore.
    std::env::var_os(variable).map(PathBuf::from).filter(|p| p.is_absolute()).unwrap_or_else(|| maison().join(defaut))
}

pub fn maison() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

pub fn donnees() -> PathBuf {
    xdg("XDG_DATA_HOME", ".local/share")
}

/// Reglages et comptes. Les fichiers du jeu, lourds, vont dans `donnees()`.
pub fn reglages() -> PathBuf {
    xdg("XDG_CONFIG_HOME", ".config").join(DOSSIER)
}

/* --------------------------------------------------------- environnement */

/// Fichier AppImage lance par le joueur, ou rien hors d'une AppImage.
pub fn appimage() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_absolute())
}

/// A appeler avant tout autre fil : la page est dessinee par le WebKitGTK de
/// l'AppImage, dont le rendu par DMABUF laisse une fenetre noire avec les pilotes
/// NVIDIA et les Mesa recents. Le joueur garde la main s'il a pose la variable.
pub fn preparer() {
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

/// Environnement du joueur, sans ce que l'AppImage y a mis pour elle-meme : le
/// jeu, le navigateur ou le gestionnaire de fichiers chargeraient sinon nos
/// bibliotheques GTK a la place des leurs.
pub fn env_propre() -> Vec<(OsString, OsString)> {
    let appdir = std::env::var("APPDIR").ok().filter(|d| d.len() > 1);
    nettoyer(std::env::vars_os(), appdir.as_deref())
}

fn nettoyer(env: impl IntoIterator<Item = (OsString, OsString)>, appdir: Option<&str>) -> Vec<(OsString, OsString)> {
    let Some(appdir) = appdir else {
        return env.into_iter().filter(|(k, _)| k != "WEBKIT_DISABLE_DMABUF_RENDERER").collect();
    };
    const PROPRES: [&str; 7] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GDK_BACKEND", "GTK_THEME", "WEBKIT_DISABLE_DMABUF_RENDERER"];
    env.into_iter()
        .filter(|(k, _)| !PROPRES.iter().any(|p| k == p))
        .filter_map(|(k, v)| {
            let Some(t) = v.to_str().filter(|t| t.contains(appdir)) else { return Some((k, v)) };
            let reste: Vec<&str> = t.split(':').filter(|p| !p.is_empty() && !p.contains(appdir)).collect();
            (!reste.is_empty()).then(|| (k, OsString::from(reste.join(":"))))
        })
        .collect()
}

/// Lien ou dossier, dans l'application choisie par le joueur.
pub fn ouvrir(cible: &str) -> std::io::Result<()> {
    let mut enfant = std::process::Command::new("xdg-open").arg(cible).env_clear().envs(env_propre()).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn()?;
    // Sans attente, chaque lien ouvert laisserait un processus zombie.
    std::thread::spawn(move || enfant.wait());
    Ok(())
}

/* ------------------------------------------------------- cle des jetons */

/// Cle AES-256 des jetons de connexion, gardee par le trousseau de la session
/// (GNOME Keyring, KWallet). Sans trousseau, elle vit dans un fichier que seul le
/// joueur peut lire. `None` : trousseau connu mais muet, les jetons restent en memoire.
pub fn cle_jetons() -> Option<&'static [u8; 32]> {
    static CLE: OnceLock<Option<[u8; 32]>> = OnceLock::new();
    CLE.get_or_init(|| {
        let dossier = crate::magasin::fichier_store().parent().map(Path::to_path_buf).unwrap_or_default();
        // Un essai isole ne touche jamais au trousseau du joueur.
        let trousseau_permis = std::env::var_os("LAUNCHER_STORE").is_none();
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

/* ------------------------------------------- menu et demarrage de session */

/// Valeur d'`Exec` : guillemets et echappements de la norme Desktop Entry.
fn exec(f: &Path) -> String {
    let mut s = String::from("\"");
    for c in f.to_string_lossy().chars() {
        match c {
            // L'antislash compte deux fois : une pour la valeur, une pour l'argument.
            '\\' => s.push_str("\\\\\\\\"),
            '"' | '`' | '$' => {
                s.push_str("\\\\");
                s.push(c);
            }
            '%' => s.push_str("%%"),
            c => s.push(c),
        }
    }
    s.push('"');
    s
}

fn entree(f: &Path, options: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Launcher - Hub du RP\nComment=Les serveurs roleplay du HUB\nExec={}{options}\nTryExec={}\nIcon={ID}\nCategories=Game;\nStartupWMClass={DOSSIER}\nTerminal=false\n",
        exec(f),
        f.to_string_lossy().replace('\\', "\\\\")
    )
}

fn ecrire_si_change(f: &Path, octets: &[u8]) {
    if std::fs::read(f).is_ok_and(|a| a == octets) {
        return;
    }
    let _ = f.parent().map(std::fs::create_dir_all);
    if let Err(e) = std::fs::write(f, octets) {
        crate::journal::write("erreur", &format!("{} : {}", f.display(), crate::net::texte_io(&e)));
    }
}

/// Un essai isole ne doit toucher ni au menu ni a la session du joueur.
fn installee() -> Option<PathBuf> {
    if cfg!(debug_assertions) || std::env::var_os("LAUNCHER_STORE").is_some() || std::env::var_os("LAUNCHER_DATA_DIR").is_some() {
        return None;
    }
    appimage()
}

/// Une AppImage n'a pas d'installateur : le launcher pose lui-meme son entree de
/// menu et son icone, et suit le fichier s'il a ete deplace.
pub fn poser_menu() {
    let Some(f) = installee() else { return };
    ecrire_si_change(&donnees().join(format!("icons/hicolor/256x256/apps/{ID}.png")), ICONE);
    ecrire_si_change(&donnees().join(format!("applications/{ID}.desktop")), entree(&f, "").as_bytes());
}

pub fn demarrage(veut: bool) {
    let Some(f) = installee() else { return };
    let auto = xdg("XDG_CONFIG_HOME", ".config").join(format!("autostart/{ID}.desktop"));
    if veut {
        ecrire_si_change(&auto, entree(&f, " --cache").as_bytes());
    } else {
        let _ = std::fs::remove_file(auto);
    }
}

/* ----------------------------------------------------------- mise a jour */

/// Met la nouvelle AppImage a la place de l'ancienne, d'un seul renommage : une
/// coupure laisse toujours un fichier entier. Le systeme garde ouvert celui qui tourne.
pub fn remplacer(nouvelle: &Path, relance: bool) -> std::io::Result<()> {
    let actuelle = appimage().ok_or_else(|| std::io::Error::other("lance hors d'une AppImage"))?;
    poser(nouvelle, &actuelle)?;
    if relance {
        use std::os::unix::process::CommandExt;
        // Le launcher n'accepte qu'une instance : la nouvelle attend la fin de celle-ci.
        std::process::Command::new("/bin/sh")
            .args(["-c", "while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; exec \"$0\""])
            .arg(&actuelle)
            .arg(std::process::id().to_string())
            .env_clear()
            .envs(env_propre())
            .current_dir(maison())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .process_group(0)
            .spawn()?;
    }
    Ok(())
}

fn poser(nouvelle: &Path, actuelle: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    // Copie a cote d'abord : le dossier de telechargement peut etre sur un autre disque.
    let tmp = actuelle.with_file_name(format!(".{DOSSIER}.part"));
    std::fs::copy(nouvelle, &tmp)?;
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    std::fs::File::open(&tmp)?.sync_all()?;
    std::fs::rename(&tmp, actuelle)?;
    let _ = std::fs::remove_file(nouvelle);
    Ok(())
}

/// Le bureau affiche-t-il des icones de notification ? Dans un fil a part : la
/// question part aussi de taches asynchrones, ou l'appel bloquant est interdit.
pub fn zone_presente() -> bool {
    std::thread::spawn(|| -> Option<bool> {
        let c = zbus::blocking::Connection::session().ok()?;
        let nom = zbus::names::BusName::try_from("org.kde.StatusNotifierWatcher").ok()?;
        zbus::blocking::fdo::DBusProxy::new(&c).ok()?.name_has_owner(nom).ok()
    })
    .join()
    .ok()
    .flatten()
    .unwrap_or(false)
}

/* --------------------------------------------------------------- mesures */

fn champ(fichier: &str, nom: &str) -> Option<String> {
    let t = std::fs::read_to_string(fichier).ok()?;
    t.lines().find_map(|l| l.split_once(':').filter(|(k, _)| k.trim() == nom).map(|(_, v)| v.trim().to_string()))
}

pub fn memoire_totale() -> u64 {
    champ("/proc/meminfo", "MemTotal").and_then(|v| v.split(' ').next()?.parse::<u64>().ok()).unwrap_or(0) * 1024
}

pub fn processeur() -> Option<String> {
    champ("/proc/cpuinfo", "model name")
}

/// « 6.8.0-45-generic (Ubuntu 24.04.1 LTS) », pour les rapports.
pub fn version_systeme() -> String {
    let noyau = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default();
    let os = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
    match os.lines().find_map(|l| l.strip_prefix("PRETTY_NAME=")) {
        Some(n) => format!("{} ({})", noyau.trim(), n.trim_matches('"')),
        None => noyau.trim().to_string(),
    }
}

/// Carte graphique, sous le nom que donne `lspci`, a defaut son fabricant.
pub fn gpu() -> String {
    let sortie = std::process::Command::new("lspci").arg("-mm").env_clear().envs(env_propre()).output();
    if let Some(n) = sortie.ok().and_then(|o| carte_lspci(&String::from_utf8_lossy(&o.stdout))) {
        return n;
    }
    let fabricant = |n: u32| std::fs::read_to_string(format!("/sys/class/drm/card{n}/device/vendor")).ok();
    match (0..4).find_map(fabricant).as_deref().map(str::trim) {
        Some("0x10de") => "NVIDIA".into(),
        Some("0x1002") => "AMD Radeon".into(),
        Some("0x8086") => "Intel".into(),
        _ => String::new(),
    }
}

/// `01:00.0 "VGA compatible controller" "NVIDIA Corporation" "GA104 [GeForce RTX 3070]" ...`
/// Une carte dediee passe avant celle du processeur : c'est elle qu'un joueur a en tete.
fn carte_lspci(t: &str) -> Option<String> {
    let mut cartes: Vec<(bool, String)> = t
        .lines()
        .filter_map(|l| {
            let c: Vec<&str> = l.split('"').collect();
            let (classe, marque, modele) = (*c.get(1)?, *c.get(3)?, *c.get(5)?);
            if !(classe.starts_with("VGA") || classe.starts_with("3D") || classe.starts_with("Display")) {
                return None;
            }
            let court = modele.rsplit_once('[').map_or(modele, |(_, m)| m.trim_end_matches(']'));
            let marque = if marque.starts_with("NVIDIA") { "NVIDIA" } else if marque.contains("AMD") { "AMD" } else { marque.split(' ').next().unwrap_or("") };
            Some((marque == "NVIDIA", format!("{marque} {court}")))
        })
        .collect();
    cartes.sort_by_key(|(dediee, _)| !dediee);
    cartes.into_iter().next().map(|(_, n)| n)
}

/// Temps processeur consomme (ms) et memoire residente (octets) d'un processus.
pub fn mesure(pid: u32) -> Option<(f64, u64)> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Le nom du programme, entre parentheses, peut contenir des espaces.
    let c: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
    let tics = c.get(11)?.parse::<f64>().ok()? + c.get(12)?.parse::<f64>().ok()?;
    let pages = std::fs::read_to_string(format!("/proc/{pid}/statm")).ok()?.split(' ').nth(1)?.parse::<u64>().ok()?;
    // SAFETY : lecture de constantes du systeme.
    let (hz, page) = unsafe { (libc::sysconf(libc::_SC_CLK_TCK), libc::sysconf(libc::_SC_PAGESIZE)) };
    Some(((tics * 1000.0 / hz.max(1) as f64).trunc(), pages * page.max(0) as u64))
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
        let d = std::env::temp_dir().join(format!("launcher-linux-{nom}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn environnement_sans_appimage() {
        let v = |l: &[(&str, &str)]| l.iter().map(|(a, b)| (OsString::from(a), OsString::from(b))).collect::<Vec<_>>();
        let avant = v(&[("PATH", "/tmp/.mount_x/usr/bin:/usr/bin:/bin"), ("GTK_PATH", "/tmp/.mount_x/usr/lib/gtk"), ("HOME", "/home/a"), ("APPDIR", "/tmp/.mount_x"), ("GDK_BACKEND", "x11"), ("DISPLAY", ":0")]);
        assert_eq!(nettoyer(avant.clone(), Some("/tmp/.mount_x")), v(&[("PATH", "/usr/bin:/bin"), ("HOME", "/home/a"), ("DISPLAY", ":0")]));
        assert_eq!(nettoyer(avant.clone(), None), avant);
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

    #[test]
    fn remplacement_du_fichier() {
        use std::os::unix::fs::PermissionsExt;
        let d = dossier("pose");
        let (n, a) = (d.join("n.AppImage"), d.join("Mon launcher.AppImage"));
        std::fs::write(&n, b"neuf").unwrap();
        std::fs::write(&a, b"vieux").unwrap();
        poser(&n, &a).unwrap();
        assert_eq!(std::fs::read(&a).unwrap(), b"neuf");
        assert_eq!(std::fs::metadata(&a).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
    }

    #[test]
    fn cartes_et_mesures() {
        let t = "00:02.0 \"VGA compatible controller\" \"Intel Corporation\" \"UHD Graphics 630\" -r02 \"Dell\" \"x\"\n01:00.0 \"3D controller\" \"NVIDIA Corporation\" \"GA104M [GeForce RTX 3070 Mobile]\" -ra1 \"\" \"\"\n";
        assert_eq!(carte_lspci(t).as_deref(), Some("NVIDIA GeForce RTX 3070 Mobile"));
        assert_eq!(carte_lspci("00:1f.3 \"Audio device\" \"Intel\" \"x\"\n"), None);
        assert!(memoire_totale() > 1 << 28);
        assert!(espace_libre(Path::new("/")).unwrap() > 0);
        assert!(mesure(std::process::id()).unwrap().1 > 0);
        assert_eq!(exec(Path::new("/home/a/Mes jeux/x$.AppImage")), "\"/home/a/Mes jeux/x\\\\$.AppImage\"");
    }
}
