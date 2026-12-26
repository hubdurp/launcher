//! Ce que macOS demande en plus : dossiers, barre de menus, demarrage de
//! session, remplacement de l'application, mesures lues au noyau.
//!
//! L'application est livree dans une image disque pour l'installation, et dans une
//! archive .tar.gz signee pour les mises a jour : meme contenu, universel (Apple
//! Silicon et Intel).

use crate::unix::{ecrire_si_change, maison};
use std::ffi::CStr;
use std::path::{Path, PathBuf};
use tauri::menu::{Menu, PredefinedMenuItem as P, Submenu};
use tauri::AppHandle;

const ID: &str = "fr.hubdurp.launcher";

/* ------------------------------------------------------------- dossiers */

/// Dossier des donnees d'applications, l'equivalent d'%APPDATA%.
pub fn donnees() -> PathBuf {
    maison().join("Library/Application Support")
}

/// Reglages et comptes, a part des fichiers du jeu.
pub fn reglages() -> PathBuf {
    donnees().join(ID)
}

/* ------------------------------------------------------- barre de menus */

/// Barre de menus en francais. Sans menu Edition, Cmd+C et Cmd+V ne feraient rien.
pub fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let trait_ = || P::separator(app);
    let launcher = Submenu::with_items(
        app,
        "Launcher",
        true,
        &[
            &P::hide(app, Some("Masquer le launcher"))?,
            &P::hide_others(app, Some("Masquer les autres"))?,
            &P::show_all(app, Some("Tout afficher"))?,
            &trait_()?,
            &P::quit(app, Some("Quitter"))?,
        ],
    )?;
    let edition = Submenu::with_items(
        app,
        "Édition",
        true,
        &[
            &P::undo(app, Some("Annuler"))?,
            &P::redo(app, Some("Rétablir"))?,
            &trait_()?,
            &P::cut(app, Some("Couper"))?,
            &P::copy(app, Some("Copier"))?,
            &P::paste(app, Some("Coller"))?,
            &P::select_all(app, Some("Tout sélectionner"))?,
        ],
    )?;
    let fenetre = Submenu::with_items(app, "Fenêtre", true, &[&P::minimize(app, Some("Réduire"))?, &P::fullscreen(app, Some("Plein écran"))?])?;
    Menu::with_items(app, &[&launcher, &edition, &fenetre])
}

/* -------------------------------------------------- demarrage de session */

fn xml(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn agent(exe: &Path) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n\t<key>Label</key>\n\t<string>{ID}</string>\n\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>{}</string>\n\t\t<string>--cache</string>\n\t</array>\n\t<key>RunAtLoad</key>\n\t<true/>\n\t<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>\n</dict>\n</plist>\n",
        xml(&exe.to_string_lossy())
    )
}

/// Un essai isole ne doit pas toucher a la session du joueur.
pub fn demarrage(veut: bool) {
    if cfg!(debug_assertions) || std::env::var_os("LAUNCHER_STORE").is_some() || std::env::var_os("LAUNCHER_DATA_DIR").is_some() {
        return;
    }
    let f = maison().join(format!("Library/LaunchAgents/{ID}.plist"));
    match std::env::current_exe().ok().filter(|_| veut && application().is_some()) {
        Some(exe) => ecrire_si_change(&f, agent(&exe).as_bytes()),
        None => {
            let _ = std::fs::remove_file(f);
        }
    }
}

/* ----------------------------------------------------------- mise a jour */

/// L'application installee (« X.app »), ou rien quand elle ne peut pas etre remplacee :
/// ouverte depuis l'image disque, ou depuis la copie en lecture seule que macOS fait
/// d'une application restee dans les telechargements.
pub fn application() -> Option<PathBuf> {
    paquet(&std::env::current_exe().ok()?)
}

fn paquet(exe: &Path) -> Option<PathBuf> {
    let app = exe.ancestors().nth(3)?;
    let place = app.to_string_lossy();
    (app.extension()? == "app" && !place.starts_with("/Volumes/") && !place.contains("/AppTranslocation/")).then(|| app.to_path_buf())
}

/// Met la nouvelle application a la place de l'ancienne. L'archive est deja verifiee.
pub fn remplacer(archive: &Path, relance: bool) -> std::io::Result<()> {
    let actuelle = application().ok_or_else(|| std::io::Error::other("application impossible a remplacer ici"))?;
    poser(archive, &actuelle)?;
    if relance {
        use std::os::unix::process::CommandExt;
        // Le launcher n'accepte qu'une instance : la nouvelle attend la fin de celle-ci.
        std::process::Command::new("/bin/sh")
            .args(["-c", "while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open \"$0\""])
            .arg(&actuelle)
            .arg(std::process::id().to_string())
            .current_dir("/")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .process_group(0)
            .spawn()?;
    }
    Ok(())
}

fn poser(archive: &Path, actuelle: &Path) -> std::io::Result<()> {
    let erreur = |t: &str| std::io::Error::other(t.to_string());
    // A cote de l'application : meme disque, donc deux simples renommages.
    let tmp = actuelle.with_file_name(".launcher-hub-du-rp.maj");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir(&tmp)?;
    let fait = (|| {
        // Le tar du systeme garde les liens et les droits, que la signature d'Apple couvre.
        let ok = std::process::Command::new("/usr/bin/tar").arg("-xzf").arg(archive).arg("-C").arg(&tmp).status()?.success();
        let neuve = std::fs::read_dir(&tmp)?.flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|x| x == "app"));
        let neuve = neuve.filter(|p| ok && p.join("Contents/Info.plist").is_file()).ok_or_else(|| erreur("archive incomplete"))?;
        let ancienne = tmp.join("ancienne");
        std::fs::rename(actuelle, &ancienne)?;
        std::fs::rename(&neuve, actuelle).inspect_err(|_| {
            let _ = std::fs::rename(&ancienne, actuelle);
        })
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    if fait.is_ok() {
        let _ = std::fs::remove_file(archive);
    }
    fait
}

/* --------------------------------------------------------------- mesures */

fn sysctl(nom: &CStr, tampon: &mut [u8]) -> Option<usize> {
    let mut n = tampon.len();
    // SAFETY : le noyau ecrit au plus `n` octets dans le tampon, et y rend la taille ecrite.
    let r = unsafe { libc::sysctlbyname(nom.as_ptr(), tampon.as_mut_ptr().cast(), &mut n, std::ptr::null_mut(), 0) };
    (r == 0).then_some(n)
}

fn sysctl_texte(nom: &CStr) -> Option<String> {
    let mut t = [0u8; 256];
    let n = sysctl(nom, &mut t)?;
    let s = String::from_utf8_lossy(&t[..n]).trim_end_matches('\0').trim().to_string();
    (!s.is_empty()).then_some(s)
}

fn sysctl_nombre(nom: &CStr) -> Option<u64> {
    let mut t = [0u8; 8];
    sysctl(nom, &mut t)?;
    Some(u64::from_ne_bytes(t))
}

pub fn memoire_totale() -> u64 {
    sysctl_nombre(c"hw.memsize").unwrap_or(0)
}

/// « Apple M2 », ou le nom complet d'un processeur Intel.
pub fn processeur() -> Option<String> {
    sysctl_texte(c"machdep.cpu.brand_string")
}

/// « 15.1 » : c'est aussi ce que comparent les regles de Mojang.
pub fn version_systeme() -> String {
    sysctl_texte(c"kern.osproductversion").unwrap_or_default()
}

pub fn gpu() -> String {
    let sortie = std::process::Command::new("/usr/sbin/system_profiler").args(["-json", "SPDisplaysDataType"]).output();
    sortie.ok().and_then(|o| serde_json::from_slice(&o.stdout).ok()).map(|v| carte(&v)).unwrap_or_default()
}

/// La carte qui pilote un ecran, a defaut la premiere.
fn carte(v: &serde_json::Value) -> String {
    let cartes = v["SPDisplaysDataType"].as_array().map(Vec::as_slice).unwrap_or_default();
    let c = cartes.iter().find(|c| c["spdisplays_ndrvs"].is_array()).or(cartes.first());
    c.and_then(|c| c["sppci_model"].as_str()).unwrap_or_default().to_string()
}

/// Temps processeur consomme (ms) et memoire residente (octets) d'un processus.
pub fn mesure(pid: u32) -> Option<(f64, u64)> {
    let taille = std::mem::size_of::<libc::proc_taskinfo>() as i32;
    // SAFETY : structure de la taille annoncee, remplie par l'appel.
    let t = unsafe {
        let mut t: libc::proc_taskinfo = std::mem::zeroed();
        (libc::proc_pidinfo(pid as i32, libc::PROC_PIDTASKINFO, 0, (&mut t as *mut libc::proc_taskinfo).cast(), taille) == taille).then_some(t)
    }?;
    // Des tics de l'horloge du processeur : des nanosecondes sur Intel, pas sur Apple Silicon.
    let hz = sysctl_nombre(c"hw.tbfrequency").filter(|h| *h > 0).unwrap_or(1_000_000_000);
    Some((((t.pti_total_user + t.pti_total_system) as f64 * 1000.0 / hz as f64).trunc(), t.pti_resident_size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn application_remplacable() {
        let p = |s: &str| paquet(Path::new(s));
        assert_eq!(p("/Applications/L.app/Contents/MacOS/l"), Some("/Applications/L.app".into()));
        assert_eq!(p("/Volumes/L/L.app/Contents/MacOS/l"), None);
        assert_eq!(p("/private/var/folders/x/AppTranslocation/y/d/L.app/Contents/MacOS/l"), None);
        assert_eq!(p("/Users/a/launcher/target/debug/l"), None);
    }

    #[test]
    fn remplacement_du_paquet() {
        let d = std::env::temp_dir().join(format!("launcher-mac-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let paquet = |racine: &Path, contenu: &str| {
            let c = racine.join("L.app/Contents");
            std::fs::create_dir_all(&c).unwrap();
            std::fs::write(c.join("Info.plist"), contenu).unwrap();
        };
        paquet(&d.join("neuf"), "neuf");
        paquet(&d.join("Applications"), "vieux");
        let archive = d.join("maj.tar.gz");
        assert!(std::process::Command::new("/usr/bin/tar").arg("-czf").arg(&archive).arg("-C").arg(d.join("neuf")).arg("L.app").status().unwrap().success());
        let actuelle = d.join("Applications/L.app");
        let lu = || std::fs::read_to_string(actuelle.join("Contents/Info.plist")).unwrap();
        // Une archive abimee laisse l'application en place.
        let abimee = d.join("abimee.tar.gz");
        std::fs::write(&abimee, b"rien").unwrap();
        assert!(poser(&abimee, &actuelle).is_err());
        assert_eq!(lu(), "vieux");
        poser(&archive, &actuelle).unwrap();
        assert_eq!(lu(), "neuf");
        assert_eq!(std::fs::read_dir(d.join("Applications")).unwrap().count(), 1);
    }

    #[test]
    fn mesures() {
        assert!(memoire_totale() > 1 << 30);
        assert!(processeur().is_some());
        assert!(version_systeme().contains('.'));
        assert!(mesure(std::process::id()).unwrap().1 > 0);
        assert!(crate::unix::espace_libre(Path::new("/")).unwrap() > 0);
        let v = serde_json::json!({ "SPDisplaysDataType": [{ "sppci_model": "Intel UHD" }, { "sppci_model": "AMD Radeon Pro", "spdisplays_ndrvs": [] }] });
        assert_eq!(carte(&v), "AMD Radeon Pro");
        assert!(agent(Path::new("/A & B.app/x")).contains("<string>/A &amp; B.app/x</string>"));
    }
}
