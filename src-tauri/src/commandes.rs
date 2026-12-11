//! Canaux de la phase 1 (reseau et installation), portes de `src/main/main.js`.
//!
//! Chaque commande commence par la meme garde que la fenetre (`expediteur_sur`).
//! Les chemins venus de l'interface ne servent jamais tels quels : un serveur
//! se designe par son identifiant connu, un fichier par son nom dans une liste
//! que le launcher a dressee lui-meme.

use crate::etat::{self, Ctx};
use crate::install::{self, STEPS};
use crate::magasin::{self, arrondi, nombre_ou, num, vrai};
use crate::net;
use crate::paths::{layout, root_dir};
use crate::progress::Suivi;
use crate::{expediteur_sur, guide, hub, mods, modrinth, options, packs, PRINCIPALE};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

type R<T> = Result<T, String>;

fn ctx(app: &AppHandle) -> Ctx {
    Ctx::lire(&app.package_info().version.to_string())
}

fn ecrire(r: std::io::Result<()>) -> R<()> {
    r.map_err(|e| net::texte_io(&e))
}

/// Ce que fait le launcher pour un serveur : `install`, puis (phase 2) `starting`, `playing`.
static ACTIVITE: Mutex<Option<Value>> = Mutex::new(None);

fn activite_id() -> Option<String> {
    ACTIVITE.lock().unwrap().as_ref().and_then(|a| a["id"].as_str().map(String::from))
}

/// Les fichiers d'un mod ne bougent pas pendant que le jeu les tient ouverts.
fn pas_en_jeu(c: &Ctx, id: &str) -> R<()> {
    c.connue(id)?;
    if activite_id().as_deref() == Some(id) {
        return Err("Fermez le jeu avant de changer ses mods".into());
    }
    Ok(())
}

/* ------------------------------------------------------ etat et HUB */

/// `syncInstances` : rend d'ou vient la liste (`hub`, `cache`, `none`, `local`).
async fn sync_instances(c: &Ctx) -> &'static str {
    if c.mode_local() {
        return "local";
    }
    let Some(token) = c.hub_token() else { return "none" };
    let hub_url = c.cfg["auth"]["hubUrl"].as_str().unwrap_or_default().to_string();
    match tokio::try_join!(hub::fetch_instances(&hub_url, &token), hub::fetch_profile(&hub_url, &token)) {
        Ok((list, profile)) => {
            let _ = magasin::set("instancesCache", Value::Array(list));
            let _ = magasin::set("hubProfile", profile);
            "hub"
        }
        Err(hub::Echec::Jeton) => {
            // Jeton revoque : les instances ne sont plus garanties, on les retire.
            for k in ["hubToken", "hubProfile", "instancesCache", "newsCache"] {
                let _ = magasin::delete(k);
            }
            "none"
        }
        Err(hub::Echec::Autre(_)) => {
            if c.store.get("instancesCache").is_some() { "cache" } else { "none" }
        }
    }
}

#[derive(serde::Deserialize, Default)]
pub struct OptionsEtat {
    #[serde(default)]
    fast: bool,
}

/// `app:state`. Pas encore de renouvellement des comptes Microsoft ni de purge
/// des anciennes sessions du HUB : ils viennent avec les comptes (phase 3).
#[tauri::command]
pub async fn app_state(app: AppHandle, webview: Webview, options: Option<OptionsEtat>) -> R<Value> {
    expediteur_sur(&webview)?;
    let rapide = options.unwrap_or_default().fast;
    let c = ctx(&app);
    let source = if rapide && !c.mode_local() { "pending" } else { sync_instances(&c).await };
    // Relu : la synchro vient peut-etre d'ecrire la liste.
    let c = ctx(&app);
    Ok(etat::app_state(&c, source).await)
}

/// `news:list` : le dernier fil recu est garde, et relu marque comme tel si le HUB ne repond pas.
#[tauri::command]
pub async fn news_list(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    if c.mode_local() {
        return Ok(json!({ "items": c.cfg.get("news").cloned().unwrap_or(json!([])), "source": "local" }));
    }
    let Some(token) = c.hub_token() else { return Ok(json!({ "items": [], "source": "none" })) };
    match hub::fetch_news(c.cfg["auth"]["hubUrl"].as_str().unwrap_or_default(), &token).await {
        Ok(items) => {
            let _ = magasin::set("newsCache", Value::Array(items.clone()));
            Ok(json!({ "items": items, "source": "hub" }))
        }
        Err(_) => match c.store.get("newsCache").filter(|v| vrai(Some(v))) {
            Some(v) => Ok(json!({ "items": v, "source": "cache" })),
            None => Ok(json!({ "items": [], "source": "none" })),
        },
    }
}

/// Joueurs en jeu selon le HUB ; un echec rend une table vide.
#[tauri::command]
pub async fn instances_playing(app: AppHandle, webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let Some(token) = c.hub_token().filter(|_| !c.mode_local()) else { return Ok(json!({})) };
    match hub::fetch_instances(c.cfg["auth"]["hubUrl"].as_str().unwrap_or_default(), &token).await {
        Ok(list) => Ok(Value::Object(
            list.iter().map(|i| (i["id"].as_str().unwrap_or("").to_string(), if i["playing"].is_number() { i["playing"].clone() } else { Value::Null })).collect(),
        )),
        Err(_) => Ok(json!({})),
    }
}

#[tauri::command]
pub fn instance_select(app: AppHandle, webview: Webview, id: String) -> R<String> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id).map_err(|_| "Instance inconnue".to_string())?;
    ecrire(magasin::set("instance", Value::from(id.clone())))?;
    Ok(id)
}

/// Etat du serveur par Server List Ping : vient avec le lancement (phase 2).
#[tauri::command]
pub fn instance_status(app: AppHandle, webview: Webview, id: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let i = ctx(&app).instance(&id);
    if i.as_ref().map(|i| vrai(i["server"].get("host"))) != Some(true) {
        return Ok(Value::Null);
    }
    Err("Pas encore porté : instance:status".into())
}

/// Poids d'une premiere installation, garde par publication : la page d'un serveur se rouvre souvent.
static TAILLES: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(Default::default);

#[tauri::command]
pub async fn instance_size(app: AppHandle, webview: Webview, id: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let Some(i) = c.instance(&id) else { return Ok(Value::Null) };
    let cle = format!("{id}:{}", if i["build"].is_null() { String::new() } else { i["build"].to_string() });
    if let Some(t) = TAILLES.lock().unwrap().get(&cle) {
        return Ok(json!(t));
    }
    let cible = c.resolve(&id, 10)?;
    match install::estimate(&cible).await {
        Ok(t) => {
            TAILLES.lock().unwrap().insert(cle, t);
            Ok(json!(t))
        }
        Err(_) => Ok(Value::Null),
    }
}

/* -------------------------------------------------- place sur le disque */

static POIDS: LazyLock<Mutex<HashMap<String, (u64, Instant)>>> = LazyLock::new(Default::default);

fn taille_dossier(dir: &Path) -> u64 {
    let mut total = 0;
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        match e.file_type() {
            Ok(t) if t.is_dir() => total += taille_dossier(&e.path()),
            Ok(t) if t.is_file() => total += e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => {}
        }
    }
    total
}

/// Gardee dix minutes. Un identifiant libre comme « ../../.. » faisait parcourir tout le disque.
#[tauri::command]
pub async fn instance_disk(app: AppHandle, webview: Webview, id: String) -> R<u64> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id)?;
    if let Some((b, at)) = POIDS.lock().unwrap().get(&id) {
        if at.elapsed() < Duration::from_secs(600) {
            return Ok(*b);
        }
    }
    let dir = layout(&id).instance;
    let b = tokio::task::spawn_blocking(move || taille_dossier(&dir)).await.map_err(|e| e.to_string())?;
    POIDS.lock().unwrap().insert(id, (b, Instant::now()));
    Ok(b)
}

const A_GARDER: [&str; 7] = ["saves", "screenshots", "schematics", "journeymap", "xaero", "XaeroWaypoints", "XaeroWorldMap"];

#[derive(serde::Deserialize)]
pub struct OptionsDesinstall {
    #[serde(default = "vrai_par_defaut")]
    garder: bool,
}
fn vrai_par_defaut() -> bool {
    true
}

/// Desinstaller un serveur. `garder` : mondes, captures et schemas restent. Les
/// effacer ne depend jamais de la seule page : confirmation native, et corbeille.
#[tauri::command]
pub async fn instance_uninstall(app: AppHandle, webview: Webview, id: String, opts: Option<OptionsDesinstall>) -> R<Value> {
    expediteur_sur(&webview)?;
    let garder = opts.map(|o| o.garder).unwrap_or(true);
    let c = ctx(&app);
    let Some(i) = c.instance(&id) else { return Ok(json!({ "ok": false })) };
    if ACTIVITE.lock().unwrap().is_some() {
        return Ok(json!({ "ok": false, "erreur": "Fermez le jeu avant de désinstaller" }));
    }
    if !garder {
        let nom = i["name"].as_str().unwrap_or(&id).to_string();
        let ok = app
            .dialog()
            .message("Les mondes, captures et schémas partent dans la corbeille.")
            .title(format!("Supprimer {nom} avec ses mondes et ses captures ?"))
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom("Supprimer".into(), "Annuler".into()))
            .parent(&webview.window())
            .blocking_show();
        if !ok {
            return Ok(json!({ "ok": false, "annule": true }));
        }
    }
    let dir = layout(&id).instance;
    for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let nom = e.file_name().to_string_lossy().into_owned();
        let p = e.path();
        if A_GARDER.contains(&nom.as_str()) {
            if garder {
                continue;
            }
            // Corbeille indisponible : on garde plutot que d'effacer.
            if trash::delete(&p).is_err() {
                return Ok(json!({ "ok": false, "erreur": format!("Impossible de mettre {nom} à la corbeille") }));
            }
            continue;
        }
        let _ = if p.is_dir() { tokio::fs::remove_dir_all(&p).await } else { tokio::fs::remove_file(&p).await };
    }
    if !garder {
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
    let _ = tokio::fs::remove_file(layout(&id).archive).await;
    let _ = magasin::delete(&format!("installed.{id}"));
    let _ = magasin::delete(&format!("installedBuild.{id}"));
    POIDS.lock().unwrap().remove(&id);
    Ok(json!({ "ok": true }))
}

/* --------------------------------------------------------- installation */

/// Verifications avant de telecharger : mieux vaut prevenir « disque plein ».
fn preflight() -> R<()> {
    let dir = root_dir();
    std::fs::create_dir_all(&dir).map_err(|e| net::texte_io(&e))?;
    if let Some(libre) = espace_libre(&dir) {
        let go = libre as f64 / 1024f64.powi(3);
        if go < 1.5 {
            return Err(format!("DISK_FULL:{go:.1} Go"));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn espace_libre(dir: &Path) -> Option<u64> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let w: Vec<u16> = dir.as_os_str().to_string_lossy().encode_utf16().chain(Some(0)).collect();
    let mut libre = 0u64;
    // SAFETY : chemin termine par zero, sorties facultatives laissees nulles.
    let ok = unsafe { GetDiskFreeSpaceExW(w.as_ptr(), &mut libre, std::ptr::null_mut(), std::ptr::null_mut()) };
    (ok != 0).then_some(libre)
}
#[cfg(not(windows))]
fn espace_libre(_: &Path) -> Option<u64> {
    None
}

/// Avancement sur l'icone de la barre des taches : on peut faire autre chose en attendant.
fn barre_des_taches(app: &AppHandle, valeur: f64, mode: tauri::window::ProgressBarStatus) {
    if let Some(w) = app.get_webview_window(PRINCIPALE) {
        let etat = if valeur < 0.0 {
            tauri::window::ProgressBarState { status: Some(tauri::window::ProgressBarStatus::None), progress: None }
        } else {
            tauri::window::ProgressBarState { status: Some(mode), progress: Some((valeur.clamp(0.02, 1.0) * 100.0) as u64) }
        };
        let _ = w.set_progress_bar(etat);
    }
}

/// Notes de version du modpack entre deux publications (exclue, incluse).
fn pack_notes(instance: &Value, from: Option<i64>, to: i64) -> Vec<Value> {
    let Some(from) = from else { return vec![] };
    if to <= from {
        return vec![];
    }
    instance["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["build"].as_i64().is_some_and(|b| b > from && b <= to) && vrai(c.get("note")))
        .cloned()
        .collect()
}

#[derive(serde::Deserialize, Default)]
pub struct OptionsJeu {
    id: String,
    #[serde(default)]
    repair: bool,
    #[serde(default)]
    only: bool,
}

/// `game:play`. En phase 1 : installation et reparation. Le lancement du jeu
/// (Java, vigie, journal) vient en phase 2 : il rend un guide explicite.
#[tauri::command]
pub async fn game_play(app: AppHandle, webview: Webview, opts: OptionsJeu) -> R<Value> {
    expediteur_sur(&webview)?;
    // Deux clics rapproches lancaient deux installations sur les memes fichiers.
    {
        let mut a = ACTIVITE.lock().unwrap();
        if a.is_some() {
            return Ok(json!({ "ok": false, "guide": guide::from_error("BUSY") }));
        }
        *a = Some(json!({ "id": opts.id, "phase": "install", "since": crate::mojang::now_ms() }));
    }
    let r = jouer(&app, &opts).await;
    *ACTIVITE.lock().unwrap() = None;
    Ok(r)
}

async fn jouer(app: &AppHandle, opts: &OptionsJeu) -> Value {
    let c = ctx(app);
    let avant = (|| -> R<(install::Cible, Value)> {
        let r = etat::reglages(&c);
        let cible = c.resolve(&opts.id, r["concurrency"].as_u64().unwrap_or(10) as usize)?;
        preflight()?;
        let instance = c.instance(&opts.id).unwrap_or_default();
        // Le compte suit l'instance.
        let Some(stored) = c.stored_for(&instance) else {
            return Err(if c.mode_de(&instance) == "microsoft" { "NEED_MICROSOFT".into() } else { "NEED_HUB".into() });
        };
        // Le renouvellement du jeton Microsoft vient avec les comptes (phase 3) :
        // l'installation n'en a pas besoin, le lancement si.
        if let (Some(t), Some(u)) = (stored["type"].as_str(), stored["uuid"].as_str()) {
            let _ = magasin::set(&format!("lastAccount.{t}"), Value::from(u));
        }
        Ok((cible, stored))
    })();
    let (cible, compte) = match avant {
        Ok(x) => x,
        Err(e) => return json!({ "ok": false, "guide": guide::from_error(&e) }),
    };
    let instance = c.instance(&opts.id).unwrap_or_default();
    let id = opts.id.clone();
    net::reset_downloads();
    {
        let r = etat::reglages(&c);
        net::set_speed_limit(nombre_ou(r.get("speedLimit"), 0.0) * 1024.0 * 1024.0);
    }

    let app2 = app.clone();
    let id2 = id.clone();
    let suivi = Suivi::new(&STEPS, move |mut p| {
        let index = p["index"].as_f64().unwrap_or(0.0);
        let pct = p["percent"].as_f64();
        let mode = if p["stalled"] == true {
            tauri::window::ProgressBarStatus::Paused
        } else if pct.is_none() {
            tauri::window::ProgressBarStatus::Indeterminate
        } else {
            tauri::window::ProgressBarStatus::Normal
        };
        barre_des_taches(&app2, (index + pct.unwrap_or(0.0) / 100.0) / (STEPS.len() as f64 + 1.0), mode);
        p["instance"] = Value::from(id2.clone());
        let _ = app2.emit_to(PRINCIPALE, "game:progress", p);
    });

    let build_avant = etat::build_installe(&c, &layout(&id).root, &id).as_i64();
    let o = install::Options {
        concurrency: etat::reglages(&c)["concurrency"].as_u64().unwrap_or(10) as usize,
        repair: opts.repair,
        compte: compte["type"].as_str().map(String::from),
        note: Box::new(|_n| {}),
    };
    let res = install::install(&cible, &suivi, &o).await;
    suivi.stop();
    barre_des_taches(app, -1.0, tauri::window::ProgressBarStatus::None);
    let installe = match res {
        Ok(i) => i,
        Err(e) => {
            if net::downloads_cancelled() {
                net::reset_downloads();
                return json!({ "ok": false, "annule": true });
            }
            return json!({ "ok": false, "guide": guide::from_error(&e.message) });
        }
    };
    let _ = magasin::set(&format!("installed.{id}"), Value::Bool(true));
    // Quoi de neuf : les notes des publications que le joueur vient de recevoir.
    if let Some(b) = installe.build {
        let _ = magasin::set(&format!("installedBuild.{id}"), json!(b));
        let notes = pack_notes(&instance, build_avant, b);
        if !notes.is_empty() {
            let _ = app.emit_to(PRINCIPALE, "game:event", json!({ "type": "whatsnew", "name": instance["name"], "build": b, "notes": notes }));
        }
    }
    // Une reparation repare, rien de plus : le joueur relance quand il veut.
    if opts.repair {
        return json!({ "ok": true, "repaired": true, "bilan": installe.bilan });
    }
    // « Installer » installe : le joueur lance quand il veut.
    if opts.only {
        return json!({ "ok": true, "installed": true });
    }
    json!({ "ok": false, "guide": { "title": "Pas encore porté : lancement du jeu", "text": "Le jeu est installé.", "action": null } })
}

#[tauri::command]
pub fn install_pause(webview: Webview, v: Option<bool>) -> R<bool> {
    expediteur_sur(&webview)?;
    let v = v.unwrap_or(false);
    net::set_paused(v);
    Ok(v)
}

#[tauri::command]
pub fn install_cancel(webview: Webview) -> R<bool> {
    expediteur_sur(&webview)?;
    net::cancel_downloads();
    Ok(true)
}

#[tauri::command]
pub fn game_activity(webview: Webview) -> R<Value> {
    expediteur_sur(&webview)?;
    Ok(ACTIVITE.lock().unwrap().clone().unwrap_or(Value::Null))
}

/* ------------------------------------------------------------ reglages */

#[tauri::command]
pub fn settings_set(app: AppHandle, webview: Webview, patch: Option<Map<String, Value>>) -> R<Value> {
    expediteur_sur(&webview)?;
    let patch = patch.unwrap_or_default();
    ecrire(magasin::modifier(|m| {
        for k in ["concurrency", "speedLimit", "updateEvery"] {
            if let Some(v) = patch.get(k) {
                m.insert(k.into(), num(nombre_ou(Some(v), 0.0)));
            }
        }
        for k in ["autoUpdate", "zone", "demarrage"] {
            if let Some(v) = patch.get(k) {
                m.insert(k.into(), Value::Bool(vrai(Some(v))));
            }
        }
        // Demarrer avec Windows sans zone de notification ouvrirait la fenetre a chaque session.
        if patch.get("demarrage") == Some(&Value::Bool(true)) {
            m.insert("zone".into(), Value::Bool(true));
        }
    }))?;
    // Zone de notification et demarrage avec Windows : phase 4.
    let r = etat::reglages(&ctx(&app));
    net::set_speed_limit(nombre_ou(r.get("speedLimit"), 0.0) * 1024.0 * 1024.0);
    Ok(r)
}

#[tauri::command]
pub fn game_settings_set(app: AppHandle, webview: Webview, patch: Option<Map<String, Value>>) -> R<Value> {
    expediteur_sur(&webview)?;
    let patch = patch.unwrap_or_default();
    let mut garde = Map::new();
    for k in ["renderDistance", "simulationDistance", "maxFps"] {
        let n = magasin::nombre(patch.get(k));
        if n.is_finite() {
            garde.insert(k.into(), num(n));
        }
    }
    if let Some(v) = patch.get("fullscreen") {
        garde.insert("fullscreen".into(), Value::Bool(vrai(Some(v))));
    }
    // 0 : taille du jeu par defaut. Sinon bornee a des tailles d'ecran plausibles.
    for (k, min, max) in [("width", 640.0, 7680.0), ("height", 480.0, 4320.0)] {
        if let Some(v) = patch.get(k) {
            let v = arrondi(nombre_ou(Some(v), 0.0));
            garde.insert(k.into(), num(if v == 0.0 { 0.0 } else { v.min(max).max(min) }));
        }
    }
    for (k, permis) in [("gc", &["g1", "zgc"][..]), ("surLancement", &["reduire", "garder"][..]), ("preset", &["leger", "equilibre", "eleve", "perso"][..])] {
        if let Some(v) = patch.get(k).and_then(Value::as_str).filter(|v| permis.contains(v)) {
            garde.insert(k.into(), Value::from(v));
        }
    }
    ecrire(magasin::modifier(|m| {
        let j = m.entry("jeu").or_insert_with(|| json!({}));
        if !j.is_object() {
            *j = json!({});
        }
        j.as_object_mut().unwrap().extend(garde);
    }))?;
    Ok(etat::reglages_jeu(&ctx(&app)))
}

#[derive(serde::Deserialize)]
pub struct Ram {
    max: Option<Value>,
    instance: Option<String>,
}

#[tauri::command]
pub fn settings_ram(app: AppHandle, webview: Webview, ram: Option<Ram>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let plafond = etat::ram_plafond();
    let ram = ram.unwrap_or(Ram { max: None, instance: None });
    // Instance a memoire propre : son reglage a elle, le minimum du HUB pouvant passer le plafond.
    if let Some(i) = ram.instance.as_deref().and_then(|id| c.instance(id)) {
        if etat::ram_pour(&c, &i)["propre"] == true {
            let plancher = nombre_ou(i["ram"].get("min"), 2.0);
            // Entier obligatoire : « -Xmx6.5G » empeche la JVM de demarrer.
            let v = arrondi(plancher.max(plafond.max(plancher).min(nombre_ou(ram.max.as_ref(), plancher))));
            ecrire(magasin::set(&format!("ramInstance.{}", i["id"].as_str().unwrap_or("")), num(v)))?;
            return Ok(etat::ram_pour(&ctx(&app), &i));
        }
    }
    let n = arrondi(magasin::nombre(ram.max.as_ref()));
    let max = 2f64.max(plafond.min(if n == 0.0 || n.is_nan() { 6.0 } else { n })).floor();
    let value = json!({ "min": num(2f64.min(max)), "max": num(max) });
    ecrire(magasin::set("ram", value.clone()))?;
    Ok(value)
}

/// Reinitialiser l'affichage : reglages video prudents et shaders coupes. options.txt est sauvegarde a cote.
#[tauri::command]
pub fn game_reset_video(app: AppHandle, webview: Webview, id: String) -> R<Value> {
    expediteur_sur(&webview)?;
    // Sans ce controle, la page faisait reecrire un options.txt hors des instances.
    ctx(&app).connue(&id)?;
    let dir = layout(&id).instance;
    let fichier = dir.join("options.txt");
    if let Ok(texte) = std::fs::read_to_string(&fichier) {
        let _ = std::fs::copy(&fichier, format!("{}.avant-reinit", fichier.display()));
        let prudents: [(&str, &str); 10] = [
            ("renderDistance", "8"), ("simulationDistance", "6"), ("maxFps", "120"), ("enableVsync", "true"), ("fullscreen", "false"),
            ("mipmapLevels", "2"), ("biomeBlendRadius", "1"), ("entityDistanceScaling", "0.75"), ("graphicsMode", "0"), ("renderClouds", "\"fast\""),
        ];
        let lignes: Vec<String> = texte
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .map(|l| {
                let k = l.find(':').filter(|i| *i > 0).map(|i| &l[..i]).unwrap_or("");
                match prudents.iter().find(|(p, _)| *p == k) {
                    Some((p, v)) => format!("{p}:{v}"),
                    None => l.to_string(),
                }
            })
            .collect();
        std::fs::write(&fichier, lignes.join("\n")).map_err(|e| net::texte_io(&e))?;
    }
    let iris = dir.join("config").join("iris.properties");
    if let Ok(ir) = std::fs::read_to_string(&iris) {
        let _ = std::fs::copy(&iris, format!("{}.avant-reinit", iris.display()));
        let re = regex::Regex::new(r"(?m)^enableShaders=.*$").unwrap();
        let neuf = if re.is_match(&ir) { re.replace(&ir, "enableShaders=false").into_owned() } else { format!("{}\nenableShaders=false\n", ir.trim_end()) };
        std::fs::write(&iris, neuf).map_err(|e| net::texte_io(&e))?;
    }
    // Les reglages du launcher sont reecrits a chaque lancement : ils suivent.
    ecrire(magasin::modifier(|m| {
        let j = m.entry("jeu").or_insert_with(|| json!({}));
        if !j.is_object() {
            *j = json!({});
        }
        let j = j.as_object_mut().unwrap();
        for (k, v) in [("renderDistance", json!(8)), ("simulationDistance", json!(6)), ("maxFps", json!(120)), ("fullscreen", json!(false)), ("preset", json!("leger"))] {
            j.insert(k.into(), v);
        }
    }))?;
    Ok(etat::reglages_jeu(&ctx(&app)))
}

/* ------------------------------------------------------- reglages repris */

fn autres(c: &Ctx, id: &str) -> Vec<(String, String, PathBuf)> {
    c.instances()
        .iter()
        .filter(|i| i["id"] != id)
        .filter_map(|i| {
            let iid = i["id"].as_str()?.to_string();
            Some((iid.clone(), i["name"].as_str().unwrap_or("").to_string(), layout(&iid).instance))
        })
        .collect()
}

#[tauri::command]
pub fn options_sources(app: AppHandle, webview: Webview, id: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    c.connue(&id)?;
    Ok(Value::Array(options::sources(&autres(&c, &id)).into_iter().map(|s| json!({ "key": s.key, "label": s.label, "mtime": s.mtime })).collect()))
}

/// L'interface ne designe qu'une source de la liste, jamais un chemin.
#[tauri::command]
pub fn options_import(app: AppHandle, webview: Webview, id: String, key: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    c.connue(&id)?;
    if activite_id().as_deref() == Some(id.as_str()) {
        return Err("Fermez le jeu avant d\u{2019}importer vos options".into());
    }
    let s = options::sources(&autres(&c, &id)).into_iter().find(|s| s.key == key).ok_or("Cette installation est introuvable")?;
    let n = options::import_into(&s.file, &layout(&id).instance.join("options.txt")).map_err(|e| net::texte_io(&e))?;
    Ok(json!({ "count": n, "label": s.label }))
}

/* ------------------------------------------------------------------ mods */

/// Ce que montre la page Mods d'un serveur : optionnels (manifeste du HUB, ou
/// derniere copie si le HUB ne repond pas) et mods personnels.
async fn mods_view(c: &Ctx, id: &str) -> R<Value> {
    let cible = c.resolve(id, 10)?;
    let instance = c.connue(id)?;
    let paths = layout(id);
    let mut remote: Option<(Map<String, Value>, Value)> = None;
    let mut offline = false;
    if !cible.pack_base_url.is_empty() {
        match crate::pack::fetch_manifest(&cible.pack_base_url, &paths.manifest, &cible.pack_headers).await {
            Ok(r) => remote = Some((r.files, r.mods)),
            Err(_) => {
                offline = true;
                if let Some(saved) = install::manifeste_garde(id) {
                    let mods = if saved["mods"].is_null() { json!({ "allowCustom": false, "optional": [] }) } else { saved["mods"].clone() };
                    remote = Some((saved["files"].as_object().cloned().unwrap_or_default(), mods));
                }
            }
        }
    }
    let m = remote.as_ref().map(|r| r.1.clone()).unwrap_or(Value::Null);
    let choices = mods::load_choices(&paths.instance);
    let policy = mods::custom_policy(&m);
    let optional: Vec<Value> = m["optional"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|o| {
            json!({
                "key": o["key"], "name": o["name"],
                "description": if vrai(o.get("description")) { o["description"].clone() } else { json!("") },
                "enabled": mods::is_on(o, &choices), "default": o["default"] != false,
            })
        })
        .collect();
    Ok(json!({
        "name": instance["name"],
        "offline": offline,
        "running": activite_id().as_deref() == Some(id),
        "allowCustom": m["allowCustom"] == true,
        // Liste des mods permis, quand le serveur en tient une : montree au joueur.
        "allowed": if policy.restricted { Value::Array(policy.list.clone()) } else { Value::Null },
        "optional": optional,
        "custom": mods::list_custom(&paths.instance, Some(&policy)).await,
    }))
}

/// Politique des mods personnels d'apres la derniere copie du manifeste.
fn saved_policy(id: &str) -> Option<mods::Politique> {
    install::manifeste_garde(id).map(|s| mods::custom_policy(&s["mods"]))
}

#[tauri::command]
pub async fn mods_view_cmd(app: AppHandle, webview: Webview, id: String) -> R<Value> {
    expediteur_sur(&webview)?;
    mods_view(&ctx(&app), &id).await
}

#[tauri::command]
pub async fn mods_optional(app: AppHandle, webview: Webview, id: String, key: Value, enabled: Option<bool>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    pas_en_jeu(&c, &id)?;
    let k = match &key {
        Value::String(s) => s.clone(),
        o => o.to_string(),
    };
    ecrire(mods::save_choice(&layout(&id).instance, &k, enabled == Some(true)))?;
    mods_view(&c, &id).await
}

/* Fichiers deposes : seuls ceux que l'evenement natif de glisser-deposer a
 * vus passent. Un chemin invente par une page detournee est ignore, et le
 * joueur choisit alors lui-meme dans le selecteur de Windows. */
static DEPOSES: LazyLock<Mutex<HashMap<PathBuf, Instant>>> = LazyLock::new(Default::default);

pub fn noter_deposes(chemins: &[PathBuf]) {
    let mut d = DEPOSES.lock().unwrap();
    d.retain(|_, fin| *fin > Instant::now());
    for c in chemins {
        if d.len() < 500 {
            d.insert(std::path::absolute(c).unwrap_or(c.clone()), Instant::now() + Duration::from_secs(300));
        }
    }
}

fn chemins_deposes(files: &[String]) -> Option<Vec<PathBuf>> {
    let mut d = DEPOSES.lock().unwrap();
    let mut ok = vec![];
    for f in files {
        let p = std::path::absolute(f).unwrap_or(PathBuf::from(f));
        if d.remove(&p).is_some_and(|fin| fin >= Instant::now()) {
            ok.push(p);
        }
    }
    (!ok.is_empty()).then_some(ok)
}

async fn choisir(app: &AppHandle, webview: &Webview, titre: &str, filtre: (&str, &[&str])) -> Vec<PathBuf> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title(titre)
        .add_filter(filtre.0, filtre.1)
        .set_parent(&webview.window())
        .pick_files(move |r| {
            let _ = tx.send(r.unwrap_or_default().into_iter().filter_map(|f| f.into_path().ok()).collect::<Vec<_>>());
        });
    rx.await.unwrap_or_default()
}

/// Ajout par le selecteur de fichiers, ou par des fichiers deposes sur la page.
#[tauri::command]
pub async fn mods_add(app: AppHandle, webview: Webview, id: String, files: Option<Vec<String>>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    pas_en_jeu(&c, &id)?;
    let mut liste = files.map(|f| f.into_iter().take(100).collect::<Vec<_>>()).and_then(|f| chemins_deposes(&f));
    if liste.is_none() {
        let pick = choisir(&app, &webview, "Ajouter des mods", ("Mods Fabric", &["jar"])).await;
        if pick.is_empty() {
            return Ok(json!({ "added": [], "refused": [], "view": mods_view(&c, &id).await? }));
        }
        liste = Some(pick);
    }
    let l: Vec<PathBuf> = liste.unwrap().into_iter().take(100).collect();
    let mut r = mods::add_custom(&layout(&id).instance, &l, saved_policy(&id).as_ref()).await.map_err(|e| net::texte_io(&e))?;
    r["view"] = mods_view(&c, &id).await?;
    Ok(r)
}

#[tauri::command]
pub async fn mods_toggle(app: AppHandle, webview: Webview, id: String, file: String, enabled: Option<bool>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    pas_en_jeu(&c, &id)?;
    mods::set_custom(&layout(&id).instance, &file, enabled == Some(true))?;
    mods_view(&c, &id).await
}

/// Un mod retire part a la corbeille : une erreur de clic se rattrape.
#[tauri::command]
pub async fn mods_remove(app: AppHandle, webview: Webview, id: String, file: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    pas_en_jeu(&c, &id)?;
    let cible = mods::custom_file(&layout(&id).instance, &file)?;
    if trash::delete(&cible).is_err() {
        let _ = std::fs::remove_file(&cible);
    }
    mods_view(&c, &id).await
}

fn ouvrir_dossier(app: &AppHandle, dir: &Path) -> R<String> {
    std::fs::create_dir_all(dir).map_err(|e| net::texte_io(&e))?;
    // `shell.openPath` rend une chaine vide en cas de succes.
    match app.opener().open_path(dir.to_string_lossy(), None::<&str>) {
        Ok(()) => Ok(String::new()),
        Err(e) => Ok(e.to_string()),
    }
}

#[tauri::command]
pub fn mods_folder(app: AppHandle, webview: Webview, id: String) -> R<String> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id)?;
    ouvrir_dossier(&app, &mods::perso_dir(&layout(&id).instance))
}

/* Mises a jour des mods personnels par Modrinth. */
static MAJ_MODS: LazyLock<Mutex<HashMap<String, Map<String, Value>>>> = LazyLock::new(Default::default);

#[tauri::command]
pub async fn mods_updates(app: AppHandle, webview: Webview, id: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    let cible = c.resolve(&id, 10)?;
    let dir = layout(&id).instance;
    let files: Vec<(String, PathBuf)> = mods::list_custom(&dir, None)
        .await
        .into_iter()
        .filter_map(|m| m["file"].as_str().map(|f| (f.to_string(), mods::perso_dir(&dir).join(f))))
        .collect();
    let mut found = modrinth::check_updates(&files, &cible.minecraft).await?;
    // Une version que le serveur n'a pas encore permise ne se propose pas.
    if let Some(p) = saved_policy(&id).filter(|p| p.restricted) {
        found.retain(|_, u| p.sha1.contains(&u["sha1"].as_str().unwrap_or("").to_lowercase()));
    }
    let vue: Map<String, Value> = found.iter().map(|(f, u)| (f.clone(), json!({ "version": u["version"], "size": u["size"] }))).collect();
    MAJ_MODS.lock().unwrap().insert(id, found);
    Ok(Value::Object(vue))
}

/// Une mise a jour (`file`), ou toutes celles trouvees a la derniere verification.
#[tauri::command]
pub async fn mods_update(app: AppHandle, webview: Webview, id: String, file: Option<String>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    pas_en_jeu(&c, &id)?;
    let found = MAJ_MODS.lock().unwrap().get(&id).cloned().unwrap_or_default();
    let cibles: Vec<String> = match file.filter(|f| !f.is_empty()) {
        Some(f) => vec![f],
        None => found.keys().cloned().collect(),
    };
    let dir = layout(&id).instance;
    let tmp = root_dir().join("cache").join("modrinth").join(format!("{}-{}", std::process::id(), crate::mojang::now_ms()));
    let mut done = vec![];
    let mut failed = vec![];
    for f in cibles {
        let Some(u) = found.get(&f) else { continue };
        match modrinth::fetch_update(u, &tmp).await {
            Ok(jar) => match mods::add_custom(&dir, &[jar], saved_policy(&id).as_ref()).await {
                Ok(r) => {
                    if let Some(a) = r["added"].get(0) {
                        done.push(format!("{} {}", a["name"].as_str().unwrap_or(""), u["version"].as_str().unwrap_or("")));
                        if let Some(m) = MAJ_MODS.lock().unwrap().get_mut(&id) {
                            m.shift_remove(&f);
                        }
                    }
                    for x in r["refused"].as_array().into_iter().flatten() {
                        failed.push(format!("{} : {}", x["name"].as_str().unwrap_or(""), x["reason"].as_str().unwrap_or("")));
                    }
                }
                Err(e) => failed.push(format!("{f} : {}", net::texte_io(&e))),
            },
            Err(e) => failed.push(format!("{f} : {}", e.message)),
        }
    }
    let _ = tokio::fs::remove_dir_all(&tmp).await;
    Ok(json!({ "done": done, "failed": failed, "view": mods_view(&c, &id).await? }))
}

/* --------------------------------------------- packs de textures, shaders */

async fn packs_view(id: &str, kind: &str) -> R<Value> {
    let dir = layout(id).instance;
    let mut v = json!({ "kind": kind, "packs": packs::list(&dir, kind, &install::fichiers_du_pack(id))? });
    if kind == "shaders" {
        // Les shaders passent par Iris : sans lui, rien ne s'affichera en jeu.
        let ids = mods::pack_ids(&dir);
        let perso = mods::list_custom(&dir, saved_policy(id).as_ref()).await;
        v["iris"] = Value::Bool(ids.contains_key("iris") || perso.iter().any(|m| m["enabled"] == true && m["problem"].is_null() && m["id"] == "iris"));
    }
    Ok(v)
}

fn installs(c: &Ctx, id: &str) -> Vec<options::Installation> {
    options::installations(&autres(c, id))
}

#[tauri::command]
pub async fn packs_view_cmd(app: AppHandle, webview: Webview, id: String, kind: String) -> R<Value> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id)?;
    packs::kind_dir(&kind)?;
    packs_view(&id, &kind).await
}

#[tauri::command]
pub async fn packs_add(app: AppHandle, webview: Webview, id: String, kind: String, files: Option<Vec<String>>) -> R<Value> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id)?;
    packs::kind_dir(&kind)?;
    let mut liste = files.map(|f| f.into_iter().take(50).collect::<Vec<_>>()).and_then(|f| chemins_deposes(&f));
    if liste.is_none() {
        let titre = if kind == "shaders" { "Ajouter des shaders" } else { "Ajouter des packs de textures" };
        let pick = choisir(&app, &webview, titre, ("Archives .zip", &["zip"])).await;
        if pick.is_empty() {
            return Ok(json!({ "added": [], "refused": [], "view": packs_view(&id, &kind).await? }));
        }
        liste = Some(pick);
    }
    let l: Vec<PathBuf> = liste.unwrap().into_iter().take(50).collect();
    let mut r = packs::add(&layout(&id).instance, &kind, &l, &install::fichiers_du_pack(&id))?;
    r["view"] = packs_view(&id, &kind).await?;
    Ok(r)
}

#[tauri::command]
pub async fn packs_remove(app: AppHandle, webview: Webview, id: String, kind: String, file: String) -> R<Value> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id)?;
    let dir = layout(&id).instance;
    let cible = packs::pack_path(&dir, &kind, &file)?;
    let nom = cible.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if install::fichiers_du_pack(&id).contains(&format!("{}/{nom}", packs::kind_dir(&kind)?.0)) {
        return Err("Ce pack vient du modpack : il reviendrait au prochain lancement".into());
    }
    if trash::delete(&cible).is_err() {
        return Err("Pack en cours d’utilisation : fermez le jeu, puis réessayez".into());
    }
    packs_view(&id, &kind).await
}

#[tauri::command]
pub fn packs_folder(app: AppHandle, webview: Webview, id: String, kind: String) -> R<String> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id)?;
    ouvrir_dossier(&app, &packs::packs_dir(&layout(&id).instance, &kind)?)
}

#[tauri::command]
pub fn packs_sources(app: AppHandle, webview: Webview, id: String, kind: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    c.connue(&id)?;
    Ok(Value::Array(packs::sources(&installs(&c, &id), &kind)?.into_iter().map(|(i, n)| json!({ "key": i.key, "label": i.label, "count": n })).collect()))
}

#[tauri::command]
pub fn packs_source_list(app: AppHandle, webview: Webview, id: String, kind: String, key: String) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    c.connue(&id)?;
    let src = installs(&c, &id).into_iter().find(|s| s.key == key).ok_or("Installation introuvable")?;
    let mine: HashSet<String> = packs::list(&layout(&id).instance, &kind, &HashSet::new())?.iter().filter_map(|p| p["file"].as_str().map(String::from)).collect();
    Ok(Value::Array(
        packs::list(&src.dir, &kind, &HashSet::new())?
            .into_iter()
            .map(|p| json!({ "file": p["file"], "name": p["name"], "size": p["size"], "folder": p["folder"], "have": mine.contains(p["file"].as_str().unwrap_or("")) }))
            .collect(),
    ))
}

/// L'interface ne designe qu'une installation de la liste et des packs qu'elle contient.
#[tauri::command]
pub async fn packs_import(app: AppHandle, webview: Webview, id: String, kind: String, key: String, files: Option<Vec<String>>) -> R<Value> {
    expediteur_sur(&webview)?;
    let c = ctx(&app);
    c.connue(&id)?;
    packs::kind_dir(&kind)?;
    let src = installs(&c, &id).into_iter().find(|s| s.key == key).ok_or("Installation introuvable")?;
    let voulus: HashSet<String> = files.unwrap_or_default().into_iter().collect();
    let dossier = packs::packs_dir(&src.dir, &kind)?;
    let choisis: Vec<PathBuf> = packs::list(&src.dir, &kind, &HashSet::new())?
        .iter()
        .filter_map(|p| p["file"].as_str().filter(|f| voulus.contains(*f)).map(|f| dossier.join(f)))
        .collect();
    let mut r = packs::add(&layout(&id).instance, &kind, &choisis, &install::fichiers_du_pack(&id))?;
    r["view"] = packs_view(&id, &kind).await?;
    Ok(r)
}

/* ------------------------------------------------------------- ouvertures */

/// Dossiers ouverts dans l'explorateur : seulement les notres, jamais un chemin venu de l'interface.
#[tauri::command]
pub fn open_game_dir(app: AppHandle, webview: Webview, id: String, sub: Option<String>) -> R<String> {
    expediteur_sur(&webview)?;
    ctx(&app).connue(&id)?;
    let base = layout(&id).instance;
    let dir = match sub.as_deref() {
        Some("screenshots") => base.join("screenshots"),
        _ => base,
    };
    ouvrir_dossier(&app, &dir)
}

#[tauri::command]
pub fn open_data_dir(app: AppHandle, webview: Webview) -> R<String> {
    expediteur_sur(&webview)?;
    ouvrir_dossier(&app, &root_dir())
}

/// Seul http(s) part vers le navigateur : pas de file: ni de protocole exotique.
#[tauri::command]
pub fn open_external(app: AppHandle, webview: Webview, url: Option<String>) -> R<()> {
    expediteur_sur(&webview)?;
    if let Some(u) = url.filter(|u| {
        let l = u.to_lowercase();
        l.starts_with("http://") || l.starts_with("https://")
    }) {
        let _ = app.opener().open_url(u, None::<&str>);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Seuls les chemins vus par l'evenement natif passent, une seule fois ; un
    /// chemin forge par la page renvoie au selecteur de Windows.
    #[test]
    fn deposes() {
        let vu = std::env::temp_dir().join("depose-essai.jar");
        noter_deposes(std::slice::from_ref(&vu));
        assert!(chemins_deposes(&["C:/Windows/System32/forge.jar".into()]).is_none());
        let ok = chemins_deposes(&[vu.to_string_lossy().into_owned(), "C:/forge.jar".into()]).unwrap();
        assert_eq!(ok, vec![std::path::absolute(&vu).unwrap()]);
        assert!(chemins_deposes(&[vu.to_string_lossy().into_owned()]).is_none(), "usage unique");
    }
}
