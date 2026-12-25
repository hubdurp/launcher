//! Materiel, telemetrie du jeu et deplacement du dossier de donnees : portage de
//! `system:hardware`, `core/telemetry.js`, `data:choose` et `data:move` de `main.js`.

use crate::commandes::{ctx, ACTIVITE};
use crate::{expediteur_sur, journal, magasin, net, partie};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Webview};

type R<T> = Result<T, String>;

/* ------------------------------------------------------------- materiel */

#[cfg(windows)]
fn nom_processeur() -> Option<String> {
    use windows_sys::Win32::System::Registry::*;
    let large = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let (chemin, valeur) = (large(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0"), large("ProcessorNameString"));
    let mut tampon = vec![0u16; 256];
    let mut taille = (tampon.len() * 2) as u32;
    // SAFETY : tampon et taille concordent, chaines terminees par zero.
    let r = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, chemin.as_ptr(), valeur.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), tampon.as_mut_ptr().cast(), &mut taille) };
    if r != 0 {
        return None;
    }
    let n = (taille as usize / 2).saturating_sub(1);
    Some(String::from_utf16_lossy(&tampon[..n]))
}

#[cfg(target_os = "linux")]
use crate::linux::{gpu as nom_gpu, mesure, processeur as nom_processeur};

#[cfg(not(any(windows, target_os = "linux")))]
fn nom_processeur() -> Option<String> {
    None
}

/// Carte graphique qui pilote un ecran : celle que le systeme utilise vraiment.
#[cfg(not(target_os = "linux"))]
fn nom_gpu() -> String {
    let mut c = std::process::Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_VideoController | Sort-Object { -[int64]$_.CurrentHorizontalResolution } | Select-Object -First 1 -ExpandProperty Name"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    c.output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

/// De quoi conseiller la memoire et l'edition. Rien ne quitte le PC.
#[tauri::command]
pub async fn system_hardware(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    let racine = crate::paths::root_dir();
    let (gpu, libre) = tokio::task::spawn_blocking(move || (nom_gpu(), crate::commandes::espace_libre(&racine))).await.map_err(|e| e.to_string())?;
    let _ = app;
    let integre = regex::Regex::new(r"(?i)intel|uhd|iris|radeon\(tm\) graphics|vega \d|adreno|780m|680m|880m").unwrap().is_match(&gpu);
    let cpu = nom_processeur().unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ");
    Ok(json!({
        "cpu": if cpu.is_empty() { "Processeur inconnu".to_string() } else { cpu },
        "threads": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
        "ramGb": crate::etat::ram_totale_go().round(),
        "gpu": if gpu.is_empty() { "Carte graphique inconnue".to_string() } else { gpu },
        "integrated": integre,
        "freeGb": libre.map(|b| (b as f64 / 1024f64.powi(3)).round()),
    }))
}

/* ----------------------------------------------------------- telemetrie */

/// Processeur et memoire du jeu pendant la partie, toutes les deux secondes.
/// Le processeur est un pourcentage de l'ensemble des coeurs, borne a 0..100.
#[cfg(windows)]
fn mesure(pid: u32) -> Option<(f64, u64)> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY : poignee fermee a la sortie, structures initialisees avec leur taille.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let z = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut creation, mut fin, mut noyau, mut utilisateur) = (z, z, z, z);
        let ok = GetProcessTimes(h, &mut creation, &mut fin, &mut noyau, &mut utilisateur);
        let mut m: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        m.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let ok_m = GetProcessMemoryInfo(h, &mut m, m.cb);
        CloseHandle(h);
        if ok == 0 || ok_m == 0 {
            return None;
        }
        let t = |f: FILETIME| ((u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime)) as f64;
        // Unites de 100 ns, rendues en millisecondes entieres.
        Some((((t(noyau) + t(utilisateur)) / 10_000.0).trunc(), m.WorkingSetSize as u64))
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
fn mesure(_pid: u32) -> Option<(f64, u64)> {
    None
}

/// Lance les mesures ; `arret` les coupe a la fin de la partie.
pub fn telemetrie(app: &AppHandle, pid: u32, instance: String, ram_max_octets: f64) -> Arc<AtomicBool> {
    let arret = Arc::new(AtomicBool::new(false));
    let (app, a) = (app.clone(), arret.clone());
    tauri::async_runtime::spawn(async move {
        let coeurs = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).max(1) as f64;
        let mut derniere: Option<(f64, u128)> = None;
        let mut tic = tokio::time::interval(Duration::from_secs(2));
        while !a.load(Ordering::SeqCst) {
            tic.tick().await;
            let Some((cpu_ms, ram)) = mesure(pid) else { continue };
            let now = u128::from(crate::mojang::now_ms());
            if let Some((c0, t0)) = derniere {
                let cpu = ((cpu_ms - c0) / ((now - t0).max(1) as f64)) * 100.0 / coeurs;
                let _ = app.emit_to(
                    crate::PRINCIPALE,
                    "game:event",
                    json!({ "type": "telemetry", "cpu": cpu.clamp(0.0, 100.0).round(), "ram": ram, "at": now as u64, "ramMax": ram_max_octets, "instance": instance }),
                );
            }
            derniere = Some((cpu_ms, now));
        }
    });
    arret
}

/* ------------------------------------------------- dossier de donnees */

/// Dernier dossier choisi dans le dialogue natif : seul chemin que `data_move`
/// accepte. Une page detournee ne peut donc pas faire deplacer (et vider) les
/// donnees vers un dossier qu'elle aurait choisi elle-meme.
static DOSSIER_CHOISI: Mutex<Option<PathBuf>> = Mutex::new(None);

#[tauri::command]
pub async fn data_choose(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    use tauri_plugin_dialog::DialogExt;
    let choix = tauri::async_runtime::spawn_blocking(move || app.dialog().file().set_title("Dossier des données du jeu").blocking_pick_folder()).await.map_err(|e| e.to_string())?;
    let chemin = choix.and_then(|c| c.into_path().ok());
    *DOSSIER_CHOISI.lock().unwrap() = chemin.clone();
    Ok(chemin.map(|c| Value::from(c.to_string_lossy().into_owned())).unwrap_or(Value::Null))
}

fn dedans(a: &Path, b: &Path) -> bool {
    b.strip_prefix(a).is_ok_and(|r| !r.as_os_str().is_empty())
}

fn dossier_vide_ou_absent(p: &Path) -> bool {
    std::fs::read_dir(p).map(|mut r| r.next().is_none()).unwrap_or(true)
}

fn copier(de: &Path, vers: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(vers)?;
    for e in std::fs::read_dir(de)? {
        let e = e?;
        let cible = vers.join(e.file_name());
        if e.file_type()?.is_dir() {
            copier(&e.path(), &cible)?;
        } else {
            std::fs::copy(e.path(), cible)?;
        }
    }
    Ok(())
}

/// Meme disque : un renommage. Sinon une copie, puis l'ancien dossier est supprime.
#[tauri::command]
pub async fn data_move(app: AppHandle, webview: Webview, cible: Option<String>) -> R<Value> {
    expediteur_sur(&webview)?;
    let cible = cible.unwrap_or_default();
    let defaut = cible == "defaut";
    let choisi = DOSSIER_CHOISI.lock().unwrap().clone();
    let identique = choisi.as_ref().is_some_and(|c| std::path::absolute(&cible).ok().as_deref() == std::path::absolute(c).ok().as_deref());
    if !defaut && !identique {
        return Ok(json!({ "ok": false, "erreur": "Choisis le dossier avec le bouton Parcourir" }));
    }
    if partie::EN_COURS.lock().unwrap().is_some() || ACTIVITE.lock().unwrap().is_some() {
        return Ok(json!({ "ok": false, "erreur": "Ferme le jeu et attends la fin des téléchargements" }));
    }
    // Un choix ne sert qu'une fois.
    if !defaut {
        *DOSSIER_CHOISI.lock().unwrap() = None;
    }
    let actuel = std::path::absolute(crate::paths::root_dir()).map_err(|e| e.to_string())?;
    let nom = magasin::APP_ID;
    let mut vers = if defaut { magasin::appdata().join(nom) } else { std::path::absolute(&cible).map_err(|e| e.to_string())? };
    if !defaut && vers.file_name().and_then(|n| n.to_str()) != Some(nom) {
        vers = vers.join(nom);
    }
    // Java refuse les chemins avec « ! » dans le classpath ; un dossier dans l'autre se copierait sans fin.
    if vers.to_string_lossy().contains('!') {
        return Ok(json!({ "ok": false, "erreur": "Le chemin ne doit pas contenir de point d’exclamation" }));
    }
    if vers == actuel {
        return Ok(json!({ "ok": true, "dir": vers.to_string_lossy() }));
    }
    if dedans(&actuel, &vers) || dedans(&vers, &actuel) {
        return Ok(json!({ "ok": false, "erreur": "Choisis un dossier hors du dossier actuel" }));
    }
    if vers.exists() && !dossier_vide_ou_absent(&vers) {
        return Ok(json!({ "ok": false, "erreur": "Ce dossier n’est pas vide" }));
    }
    journal::write("info", &format!("deplacement des donnees vers {}", vers.display()));
    let _ = app.emit_to(crate::PRINCIPALE, "data:move", json!({ "etat": "encours" }));
    let (a, v) = (actuel.clone(), vers.clone());
    let fait = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        if let Some(p) = v.parent() {
            std::fs::create_dir_all(p)?;
        }
        let _ = std::fs::remove_dir_all(&v);
        if std::fs::rename(&a, &v).is_err() {
            copier(&a, &v)?;
            let _ = std::fs::remove_dir_all(&a);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Err(e) = fait {
        let _ = app.emit_to(crate::PRINCIPALE, "data:move", json!({ "etat": "fini" }));
        return Ok(json!({ "ok": false, "erreur": net::texte_io(&e) }));
    }
    if defaut {
        let _ = magasin::delete("dataDir");
        if std::env::var_os("LAUNCHER_DATA_DIR").is_some() {
            std::env::remove_var("LAUNCHER_DATA_DIR");
        }
    } else {
        let _ = magasin::set("dataDir", Value::from(vers.to_string_lossy().into_owned()));
        if std::env::var_os("LAUNCHER_DATA_DIR").is_some() {
            std::env::set_var("LAUNCHER_DATA_DIR", &vers);
        }
    }
    journal::open(&crate::paths::root_dir().join("logs"));
    crate::commandes::vider_poids();
    let _ = ctx(&app);
    let _ = app.emit_to(crate::PRINCIPALE, "data:move", json!({ "etat": "fini" }));
    Ok(json!({ "ok": true, "dir": crate::paths::root_dir().to_string_lossy() }))
}
