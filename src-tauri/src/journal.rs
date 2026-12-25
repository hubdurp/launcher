//! Portage de `src/core/journal.js` : le journal du launcher, sur disque, ce
//! qu'on demande a un joueur de nous envoyer quand quelque chose ne va pas.
//! Tout y passe par `redact` : aucun jeton ne peut s'y retrouver.
//!
//! Fichier distinct de celui d'Electron (`launcher-tauri.log`) : les deux
//! versions peuvent tourner l'une apres l'autre sur le meme dossier, et leurs
//! lignes ne doivent pas se meler. Au-dela de 2 Mo, le journal courant devient
//! l'ancien : deux fichiers au plus, jamais de disque rempli par des logs.

use crate::redact::redact;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const MAX_OCTETS: u64 = 2 * 1024 * 1024;
pub const NOM: &str = "launcher-tauri.log";
pub const NOM_ANCIEN: &str = "launcher-tauri.old.log";

static FICHIER: Mutex<Option<PathBuf>> = Mutex::new(None);

/// `toISOString()` : date et heure UTC avec les millisecondes.
fn iso() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (secs, ms) = (d.as_secs() as i64, d.subsec_millis());
    let (jours, reste) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // Jours depuis 1970 vers une date civile (algorithme de Howard Hinnant).
    let z = jours + 719_468;
    let ere = z.div_euclid(146_097);
    let jde = z.rem_euclid(146_097);
    let aje = (jde - jde / 1460 + jde / 36_524 - jde / 146_096) / 365;
    let jda = jde - (365 * aje + aje / 4 - aje / 100);
    let mp = (5 * jda + 2) / 153;
    let jour = jda - (153 * mp + 2) / 5 + 1;
    let mois = if mp < 10 { mp + 3 } else { mp - 9 };
    let annee = aje + ere * 400 + i64::from(mois <= 2);
    format!("{annee:04}-{mois:02}-{jour:02}T{:02}:{:02}:{:02}.{ms:03}Z", reste / 3600, reste % 3600 / 60, reste % 60)
}

/// `toLocaleString('fr-FR')` : « 18/12/2026 14:03:05 », a l'heure du joueur.
pub fn date_locale() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::GetLocalTime;
        // SAFETY : la structure est remplie par l'appel, sans precondition.
        let t = unsafe {
            let mut t = std::mem::zeroed();
            GetLocalTime(&mut t);
            t
        };
        format!("{:02}/{:02}/{:04} {:02}:{:02}:{:02}", t.wDay, t.wMonth, t.wYear, t.wHour, t.wMinute, t.wSecond)
    }
    #[cfg(target_os = "linux")]
    return crate::linux::date_locale();
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let i = iso();
        format!("{}/{}/{} {}", &i[8..10], &i[5..7], &i[0..4], &i[11..19])
    }
}

pub fn open(dir: &Path) -> Option<PathBuf> {
    std::fs::create_dir_all(dir).ok()?;
    let f = dir.join(NOM);
    if std::fs::metadata(&f).map(|m| m.len() > MAX_OCTETS).unwrap_or(false) {
        let _ = std::fs::rename(&f, dir.join(NOM_ANCIEN));
    }
    *FICHIER.lock().unwrap() = Some(f.clone());
    write("info", &format!("--- demarrage {} ---", iso()));
    Some(f)
}

pub fn write(niveau: &str, message: &str) {
    let Some(f) = FICHIER.lock().unwrap().clone() else { return };
    let ligne = format!("[{}] [{niveau}] {}\n", &iso()[11..23], redact(message));
    // Journal inaccessible : le launcher continue.
    if let Ok(mut h) = std::fs::OpenOptions::new().create(true).append(true).open(f) {
        let _ = h.write_all(ligne.as_bytes());
    }
}

/// Chronometre une etape : `let fin = temps("installation"); ...; fin("");`
/// Les lignes `[temps]` disent ou part le temps d'un lancement lent.
pub fn temps(label: &str) -> impl FnOnce(&str) -> u128 {
    let debut = Instant::now();
    let label = label.to_string();
    move |detail| {
        let ms = debut.elapsed().as_millis();
        write("temps", &format!("{label} : {ms} ms{}", if detail.is_empty() { String::new() } else { format!(" ({detail})") }));
        ms
    }
}

/// Dernieres lignes, pour le rapport de diagnostic.
pub fn tail(lignes: usize) -> String {
    let Some(f) = FICHIER.lock().unwrap().clone() else { return String::new() };
    let Ok(t) = std::fs::read_to_string(f) else { return String::new() };
    let l: Vec<&str> = t.trim_end().split('\n').collect();
    l[l.len().saturating_sub(lignes)..].join("\n")
}

#[cfg(test)]
mod tests {
    #[test]
    fn date_iso() {
        // Le format doit etre celui de toISOString : 24 caracteres, T et Z.
        let d = super::iso();
        assert_eq!(d.len(), 24);
        assert!(d.as_bytes()[10] == b'T' && d.ends_with('Z'));
    }
}
