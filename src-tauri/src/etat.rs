//! Ce que l'interface demande pour afficher l'accueil : portage de `app:state`,
//! `settings:get`, `game:settings` et des lectures voisines de main.js.
//!
//! Phase 0 : rien ne part sur le reseau. L'etat rendu est celui que la version
//! Electron connait deja (derniere liste d'instances du HUB, vignettes en
//! cache), soit exactement ce qu'elle montre en mode `fast`.

use crate::magasin::{arrondi, nombre, nombre_ou, num, racine, vrai, Store};
use crate::secret;
use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::sync::LazyLock;

/* ------------------------------------------- filtres portes tels quels */

// Champs visuels d'une instance, ecrits dans le panneau du HUB puis poses par
// l'interface dans des styles (url("..."), degrades). Un guillemet ou une
// parenthese y fermait la valeur CSS : on n'accepte que des formes connues.
// `\w` de JavaScript est ASCII : il est ecrit en toutes lettres ici, celui de
// Rust accepterait des lettres Unicode.
static IMAGE_SURE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:https://[A-Za-z0-9_.-]+(?::[0-9]+)?/[A-Za-z0-9_\-./%~+=?&:@!,]*",
        r"|img/[A-Za-z0-9_.-]+",
        r"|data:image/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+)$"
    ))
    .unwrap()
});
static COULEUR_SURE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^#[0-9a-f]{3,8}$").unwrap());
static GALERIE_SURE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^https://[^\s"'()\\]+$"#).unwrap());

/// `imageSure` : la valeur si elle a une forme connue, sinon null.
pub fn image_sure(v: Option<&Value>) -> Value {
    match v.and_then(Value::as_str) {
        Some(s) if s.encode_utf16().count() < 300_000 && IMAGE_SURE.is_match(s) => Value::from(s),
        _ => Value::Null,
    }
}

/// `couleurSure` : la couleur, ou rien (le champ disparait, comme `undefined`).
pub fn couleur_sure(v: Option<&Value>) -> Option<Value> {
    v.and_then(Value::as_str).filter(|s| COULEUR_SURE.is_match(s)).map(Value::from)
}

/// `degradeSur` : exactement deux couleurs sures, ou rien.
pub fn degrade_sur(v: Option<&Value>) -> Option<Value> {
    let a = v?.as_array()?;
    (a.len() == 2 && a.iter().all(|c| couleur_sure(Some(c)).is_some())).then(|| Value::Array(a.clone()))
}

/* ------------------------------------------------------------ contexte */

/// Tout ce qu'une commande lit, relu a chaque appel.
pub struct Ctx {
    pub store: Store,
    pub cfg: Value,
    cle: Option<[u8; 32]>,
    pub version: String,
}

impl Ctx {
    pub fn lire(version: &str) -> Ctx {
        Ctx { store: Store::lire(), cfg: crate::magasin::pack(), cle: secret::cle(), version: version.to_string() }
    }

    pub fn mode_local(&self) -> bool {
        self.cfg["auth"]["mode"] == "offline"
    }

    pub fn instances(&self) -> Vec<Value> {
        let liste = if self.mode_local() { self.cfg.get("instances") } else { self.store.get("instancesCache") };
        liste.and_then(Value::as_array).cloned().unwrap_or_default()
    }

    pub fn hub_token(&self) -> Option<String> {
        secret::dechiffrer(self.cle.as_ref(), self.store.get("hubToken"))
    }

    /// Dechiffre un secret du magasin d'Electron (lecture seule).
    pub fn dechiffrer(&self, v: Option<&Value>) -> Option<String> {
        secret::dechiffrer(self.cle.as_ref(), v)
    }

    pub fn comptes(&self) -> Vec<Value> {
        self.store.get("accounts").and_then(Value::as_array).cloned().unwrap_or_default()
    }

    fn premium_only(&self) -> bool {
        self.cfg["auth"]["premiumOnly"] != Value::Bool(false)
    }

    pub fn logged_in(&self) -> bool {
        if self.mode_local() {
            self.comptes().iter().any(|a| a["type"] == "offline")
        } else {
            self.hub_token().is_some()
        }
    }

    fn compte_actif(&self) -> Option<&str> {
        self.store.str("activeAccount")
    }

    pub fn comptes_de_jeu(&self) -> Vec<Value> {
        let premium = self.premium_only();
        self.comptes()
            .into_iter()
            .filter(|a| a["type"] == "msa" || a["type"] == "offline" || (!premium && a["type"] == "mojang"))
            .collect()
    }

    pub fn active_stored(&self) -> Option<Value> {
        let liste = self.comptes_de_jeu();
        let actif = self.compte_actif();
        liste.iter().find(|a| a["uuid"].as_str().is_some() && a["uuid"].as_str() == actif).cloned().or_else(|| liste.first().cloned())
    }

    pub fn mode_de(&self, i: &Value) -> &'static str {
        if self.premium_only() || i["account"] == "microsoft" { "microsoft" } else { "hub" }
    }

    /// `storedFor` : le compte qui jouera cette instance.
    pub fn stored_for(&self, i: &Value) -> Option<Value> {
        let comptes = self.comptes();
        if self.mode_local() {
            return comptes.into_iter().find(|a| a["type"] == "offline");
        }
        let voulu = if self.mode_de(i) == "microsoft" { "msa" } else { "mojang" };
        let actif = self.compte_actif();
        if let Some(a) = comptes.iter().find(|a| a["uuid"].as_str().is_some() && a["uuid"].as_str() == actif) {
            if a["type"] == voulu {
                return Some(a.clone());
            }
        }
        let dernier = self.store.str(&format!("lastAccount.{voulu}"));
        comptes
            .iter()
            .find(|a| a["uuid"].as_str().is_some() && a["uuid"].as_str() == dernier && a["type"] == voulu)
            .or_else(|| comptes.iter().find(|a| a["type"] == voulu))
            .cloned()
    }

    pub fn current_id(&self) -> Value {
        let liste = self.instances();
        let sauve = self.store.get("instance");
        if let Some(s) = sauve.filter(|s| liste.iter().any(|i| &i["id"] == *s)) {
            return s.clone();
        }
        liste.first().map(|i| i["id"].clone()).unwrap_or(Value::Null)
    }

    pub fn hub_origin(&self) -> Option<String> {
        url::Url::parse(self.cfg["auth"]["hubUrl"].as_str()?).ok().map(|u| u.origin().ascii_serialization())
    }
}

pub fn compte_public(a: Option<Value>) -> Value {
    match a {
        Some(a) => json!({ "uuid": a["uuid"], "username": a["username"], "type": a["type"] }),
        None => Value::Null,
    }
}

/* ------------------------------------------------------------- memoire */

pub fn ram_totale_go() -> f64 {
    arrondi(ram_totale_exacte())
}

/// Sans arrondi, pour comparer a un seuil : 7,8 Go n'en font pas 8.
pub fn ram_totale_exacte() -> f64 {
    memoire_totale() as f64 / 1024f64.powi(3)
}

#[cfg(windows)]
fn memoire_totale() -> u64 {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    // SAFETY : structure initialisee avec sa taille, comme l'exige l'API.
    unsafe {
        let mut m: MEMORYSTATUSEX = std::mem::zeroed();
        m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut m) == 0 { 0 } else { m.ullTotalPhys }
    }
}

#[cfg(target_os = "linux")]
fn memoire_totale() -> u64 {
    crate::linux::memoire_totale()
}

#[cfg(target_os = "macos")]
fn memoire_totale() -> u64 {
    crate::mac::memoire_totale()
}

pub fn ram_plafond() -> f64 {
    4f64.max(32f64.min(ram_totale_go() - 2.0))
}

/// `ramPour` : memoire du jeu pour une instance, reglage global ou propre a l'instance.
pub fn ram_pour(ctx: &Ctx, i: &Value) -> Value {
    let brute = ctx.store.get("ram").cloned().unwrap_or_else(|| ctx.cfg["ram"].clone());
    let gmin = arrondi(nombre_ou(brute.get("min"), 2.0));
    let gmax = arrondi(nombre_ou(brute.get("max"), 6.0));
    let regle = &i["ram"];
    if !vrai(Some(regle)) || (!vrai(regle.get("min")) && !vrai(regle.get("default"))) {
        let mut g = brute.as_object().cloned().unwrap_or_default();
        g.insert("min".into(), num(gmin));
        g.insert("max".into(), num(gmax));
        g.insert("propre".into(), Value::Bool(false));
        return Value::Object(g);
    }
    let min = nombre_ou(regle.get("min"), 0.0);
    let choisie = nombre_ou(ctx.store.get(&format!("ramInstance.{}", i["id"].as_str().unwrap_or(""))), 0.0);
    let mut max = if choisie != 0.0 { choisie } else { gmax.max(nombre_ou(regle.get("default"), 0.0).min(ram_plafond())) };
    if max < min {
        max = min;
    }
    max = arrondi(max);
    let gmin_ou = if gmin == 0.0 || gmin.is_nan() { 2.0 } else { gmin };
    json!({ "min": num(gmin_ou.min(max)), "max": num(max), "propre": true, "plancher": if min != 0.0 { num(min) } else { Value::Null } })
}

/* ------------------------------------------------------------ vignettes */

const THUMB_PX: f64 = 128.0;
static VIGNETTES: LazyLock<std::sync::Mutex<std::collections::HashMap<String, String>>> = LazyLock::new(Default::default);

/// `thumbnail` : logo d'instance reduit a la taille ou il s'affiche.
///
/// Le HUB sert les logos en grand ; WebView2, comme Chromium, les reduirait a
/// 46 px sans mipmaps, crenele. On les reduit ici une fois (Lanczos), et on
/// garde le resultat sur disque, dans le meme cache qu'Electron.
async fn vignette(racine: &std::path::Path, v: Value, cache_only: bool) -> Value {
    // Chemins locaux (mode developpement) : deja petits et toujours disponibles.
    let Some(url) = v.as_str().filter(|u| u.starts_with("https://")).map(String::from) else { return v };
    if let Some(d) = VIGNETTES.lock().unwrap().get(&url) {
        return Value::from(d.clone());
    }
    let file = racine.join("cache").join("thumbs").join(format!("{:x}.png", Sha1::digest(url.as_bytes())));
    let mut png = tokio::fs::read(&file).await.ok();
    // Premier affichage : on ne fait attendre personne sur le reseau.
    if png.is_none() && cache_only {
        return v;
    }
    if png.is_none() {
        let fabrique = async {
            let res = crate::net::client().get(&url).timeout(std::time::Duration::from_secs(8)).send().await.ok()?;
            if !res.status().is_success() {
                return None;
            }
            let octets = res.bytes().await.ok()?;
            let sortie = tokio::task::spawn_blocking(move || -> Option<Vec<u8>> {
                let img = image::load_from_memory(&octets).ok()?;
                let (w, h) = (img.width() as f64, img.height() as f64);
                let echelle = THUMB_PX / w.max(h);
                let img = if echelle < 1.0 {
                    img.resize_exact(crate::magasin::arrondi(w * echelle) as u32, crate::magasin::arrondi(h * echelle) as u32, image::imageops::FilterType::Lanczos3)
                } else {
                    img
                };
                let mut out = std::io::Cursor::new(Vec::new());
                img.write_to(&mut out, image::ImageFormat::Png).ok()?;
                Some(out.into_inner())
            })
            .await
            .ok()??;
            if let Some(d) = file.parent() {
                tokio::fs::create_dir_all(d).await.ok()?;
            }
            tokio::fs::write(&file, &sortie).await.ok()?;
            Some(sortie)
        };
        // HUB injoignable et rien en cache : l'adresse d'origine, le navigateur fera au mieux.
        match fabrique.await {
            Some(p) => png = Some(p),
            None => return v,
        }
    }
    let data = format!("data:image/png;base64,{}", STANDARD.encode(png.unwrap()));
    VIGNETTES.lock().unwrap().insert(url, data.clone());
    Value::from(data)
}

/* ----------------------------------------------------------- app:state */

fn site_de(ctx: &Ctx, i: &Value) -> Value {
    let s = &i["site"];
    if !s.is_object() {
        return Value::Null;
    }
    let url = s["url"]
        .as_str()
        .and_then(|u| url::Url::parse(u).ok())
        .filter(|u| Some(u.origin().ascii_serialization()) == ctx.hub_origin())
        .map(|u| Value::from(u.as_str()))
        .unwrap_or(Value::Null);
    let galerie: Vec<Value> = s["gallery"]
        .as_array()
        .map(|g| g.iter().filter(|x| x.as_str().is_some_and(|x| GALERIE_SURE.is_match(x))).take(12).cloned().collect())
        .unwrap_or_default();
    json!({ "url": url, "gallery": galerie })
}

pub fn build_installe(ctx: &Ctx, racine: &std::path::Path, id: &str) -> Value {
    if let Some(n) = ctx.store.get(&format!("installedBuild.{id}")).and_then(Value::as_i64) {
        return Value::from(n);
    }
    std::fs::read(racine.join(format!("manifest_{id}.json")))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|m| m["build"].as_i64())
        .map(Value::from)
        .unwrap_or(Value::Null)
}

fn cmp_version(a: &str, b: &str) -> i32 {
    let pa: Vec<f64> = a.split('.').map(|x| nombre(Some(&Value::from(x)))).collect();
    let pb: Vec<f64> = b.split('.').map(|x| nombre(Some(&Value::from(x)))).collect();
    for k in 0..pa.len().max(pb.len()) {
        let x = pa.get(k).copied().filter(|v| !v.is_nan()).unwrap_or(0.0);
        let y = pb.get(k).copied().filter(|v| !v.is_nan()).unwrap_or(0.0);
        if x != y {
            return if x > y { 1 } else { -1 };
        }
    }
    0
}

/// `launcherNotes` : la version est notee vue des qu'il n'y a rien a montrer.
fn notes_launcher(ctx: &Ctx) -> Value {
    let courante = ctx.version.as_str();
    let vue = ctx.store.str("versionVue");
    if vue == Some(courante) {
        return Value::Null;
    }
    let toutes: Vec<Value> = serde_json::from_str(crate::magasin::NOUVEAUTES).unwrap_or_default();
    let liste: Vec<Value> = toutes
        .into_iter()
        .filter(|n| {
            let v = n["version"].as_str().unwrap_or("");
            match vue {
                None => ctx.logged_in() && v == courante,
                Some(vue) => cmp_version(v, vue) > 0 && cmp_version(v, courante) <= 0,
            }
        })
        .map(|n| json!({ "version": n["version"], "date": n["date"], "items": n["items"] }))
        .collect();
    if liste.is_empty() {
        let _ = crate::magasin::set("versionVue", Value::from(courante));
        return Value::Null;
    }
    Value::Array(liste)
}

/// Copie un champ s'il existe : un champ absent reste absent, comme `undefined`.
fn copier(dst: &mut Map<String, Value>, src: &Value, cle: &str) {
    if let Some(v) = src.get(cle) {
        dst.insert(cle.into(), v.clone());
    }
}

pub async fn app_state(ctx: &Ctx, source: &str) -> Value {
    let (racine, _) = racine(&ctx.store);
    let mut instances: Vec<Value> = vec![];
    for i in ctx.instances().iter() {
        instances.push({
            let id = i["id"].as_str().unwrap_or("");
            let mut o = Map::new();
            for k in ["id", "name", "tagline", "summary"] {
                copier(&mut o, i, k);
            }
            if let Some(c) = couleur_sure(i.get("accent")) {
                o.insert("accent".into(), c);
            }
            copier(&mut o, i, "description");
            o.insert("private".into(), Value::Bool(vrai(i.get("private"))));
            for k in ["minecraft", "loader", "server"] {
                copier(&mut o, i, k);
            }
            o.insert("ram".into(), ram_pour(ctx, i));
            o.insert("background".into(), image_sure(i.get("background")));
            if let Some(d) = degrade_sur(i.get("gradient")) {
                o.insert("gradient".into(), d);
            }
            o.insert("logo".into(), image_sure(Some(&vignette(&racine, image_sure(i.get("logo")), source == "pending").await)));
            o.insert("titleImage".into(), image_sure(i.get("titleImage")));
            o.insert("site".into(), site_de(ctx, i));
            copier(&mut o, i, "status");
            copier(&mut o, i, "news");
            o.insert("mode".into(), Value::from(ctx.mode_de(i)));
            o.insert("player".into(), compte_public(ctx.stored_for(i)));
            // Le dossier d'etat du modpack vaut preuve aussi, comme dans Electron.
            let installe = vrai(ctx.store.get(&format!("installed.{id}")))
                || racine.join("instances").join(id).join(".launcher-state.json").exists();
            o.insert("installed".into(), Value::Bool(installe));
            o.insert("playtime".into(), ctx.store.get(&format!("playtime.{id}")).filter(|v| vrai(Some(v))).cloned().unwrap_or(Value::from(0)));
            o.insert("stats".into(), ctx.store.get(&format!("stats.{id}")).filter(|v| vrai(Some(v))).cloned().unwrap_or(Value::Null));
            o.insert("build".into(), i.get("build").cloned().unwrap_or(Value::Null));
            o.insert("installedBuild".into(), build_installe(ctx, &racine, id));
            let changes = i["changes"].as_array().map(|c| c.iter().take(10).cloned().collect()).unwrap_or_default();
            o.insert("changes".into(), Value::Array(changes));
            o.insert("playing".into(), i.get("playing").cloned().unwrap_or(Value::Null));
            o.insert("lastPlayed".into(), ctx.store.get(&format!("lastPlayed.{id}")).filter(|v| vrai(Some(v))).cloned().unwrap_or(Value::from(0)));
            Value::Object(o)
        });
    }

    let actif = ctx.compte_actif();
    let comptes: Vec<Value> = ctx
        .comptes_de_jeu()
        .iter()
        .map(|a| {
            json!({
                "needsLogin": a["type"] == "msa" && secret::dechiffrer(ctx.cle.as_ref(), a.get("refresh")).is_none(),
                "uuid": a["uuid"],
                "username": a["username"],
                "type": a["type"],
                "active": a["uuid"].as_str().is_some() && a["uuid"].as_str() == actif,
            })
        })
        .collect();

    let profil = if ctx.mode_local() {
        let nom = ctx.comptes().into_iter().find(|a| a["type"] == "offline").and_then(|a| a["username"].as_str().map(String::from));
        json!({ "username": nom.unwrap_or_else(|| "Joueur".into()), "avatar": null })
    } else {
        ctx.store.get("hubProfile").filter(|v| vrai(Some(v))).cloned().unwrap_or(Value::Null)
    };

    let cfg = &ctx.cfg;
    json!({
        "version": ctx.version,
        "instances": instances,
        "selected": ctx.current_id(),
        "instancesSource": source,
        "hubLinked": ctx.mode_local() || ctx.hub_token().is_some(),
        "ram": ctx.store.get("ram").cloned().unwrap_or_else(|| cfg["ram"].clone()),
        "discordPresence": ctx.store.get("discordPresence") != Some(&Value::Bool(false)),
        "whatsNew": notes_launcher(ctx),
        "social": cfg.get("social").cloned().unwrap_or(json!([])),
        "hubSite": cfg["auth"]["hubUrl"],
        "totalRamGb": num(ram_totale_go()),
        "update": update_get(),
        "hubDiscord": cfg["discord"],
        "news": cfg.get("news").cloned().unwrap_or(json!([])),
        "authMode": cfg["auth"]["mode"],
        "loggedIn": ctx.logged_in(),
        "profile": profil,
        "microsoftEnabled": vrai(cfg["auth"].get("clientId")),
        "account": compte_public(ctx.active_stored()),
        "accounts": comptes,
    })
}

/* ---------------------------------------------------------- reglages */

const CHECK_EVERY_MIN: f64 = 30.0;

/// `reglages()` : bornes appliquees ici et pas seulement dans la page.
pub fn reglages(ctx: &Ctx) -> Value {
    let s = &ctx.store;
    let (dossier, defaut) = racine(s);
    json!({
        "concurrency": num(1f64.max(16f64.min(nombre_ou(s.get("concurrency"), 10.0)))),
        "speedLimit": num(0f64.max(100f64.min(nombre_ou(s.get("speedLimit"), 0.0)))),
        "updateEvery": num(5f64.max(60f64.min(nombre_ou(s.get("updateEvery"), CHECK_EVERY_MIN)))),
        "autoUpdate": s.get("autoUpdate") != Some(&Value::Bool(false)),
        "zone": s.get("zone") == Some(&Value::Bool(true)),
        "demarrage": s.get("demarrage") == Some(&Value::Bool(true)),
        "dataDir": dossier.to_string_lossy(),
        "dataDirDefaut": defaut,
    })
}

/// `reglagesJeu()` : seuls de vrais nombres sont repris, comme `Number.isFinite`.
pub fn reglages_jeu(ctx: &Ctx) -> Value {
    let j = ctx.store.get("jeu").cloned().unwrap_or(json!({}));
    let fini = |k: &str, d: f64| j.get(k).and_then(Value::as_f64).filter(|x| x.is_finite()).map(num).unwrap_or(num(d));
    let entier = |k: &str| j.get(k).filter(|v| v.as_f64().is_some_and(|x| x.fract() == 0.0)).cloned().unwrap_or(Value::from(0));
    let preset = j["preset"].as_str().filter(|p| ["leger", "equilibre", "eleve", "perso"].contains(p)).unwrap_or("equilibre");
    json!({
        "renderDistance": fini("renderDistance", 12.0),
        "simulationDistance": fini("simulationDistance", 8.0),
        "maxFps": fini("maxFps", 260.0),
        "fullscreen": j["fullscreen"] == Value::Bool(true),
        "width": entier("width"),
        "height": entier("height"),
        "gc": if j["gc"] == "zgc" { "zgc" } else { "g1" },
        "surLancement": if j["surLancement"] == "garder" { "garder" } else { "reduire" },
        "preset": preset,
    })
}

pub fn update_get() -> Value {
    crate::maj::etat()
}

/* ------------------------------------------------- instance resolue */

impl Ctx {
    /// `resolveInstance` : ses champs propres priment sur les reglages communs.
    ///
    /// Ce qui touche au disque, a l'authentification ou au nettoyage ne vient
    /// jamais du HUB : un HUB compromis ne doit pas pouvoir faire effacer
    /// %APPDATA% ni detourner la connexion.
    pub fn resolve(&self, id: &str, concurrency: usize) -> Result<crate::install::Cible, String> {
        static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[0-9][0-9A-Za-z.+-]{0,40}$").unwrap());
        let i = self.instances().into_iter().find(|i| i["id"] == id).ok_or_else(|| format!("Instance inconnue : {id}"))?;
        let texte = |v: &Value| match v {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            o => o.to_string(),
        };
        let (mc, loader) = (texte(&i["minecraft"]), texte(&i["loader"]));
        if !VERSION.is_match(&mc) || !(loader == "latest" || VERSION.is_match(&loader)) {
            return Err(format!("Version invalide pour {id}"));
        }
        let mut base = String::new();
        if let Some(p) = i["packBaseUrl"].as_str().filter(|p| !p.is_empty()) {
            let u = url::Url::parse(p).map_err(|e| e.to_string())?;
            // Le jeton du joueur part avec chaque requete du pack : jamais hors du HUB.
            if Some(u.origin().ascii_serialization()) != self.hub_origin() {
                return Err(format!("Adresse de pack refusee pour {id}"));
            }
            base = u.as_str().trim_end_matches('/').to_string();
        }
        let token = self.hub_token();
        let liste = |k: &str| self.cfg[k].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
        Ok(crate::install::Cible {
            id: id.to_string(),
            minecraft: mc,
            loader,
            pack_headers: match (&token, base.is_empty()) {
                (Some(t), false) => vec![("Authorization".into(), format!("Bearer {t}"))],
                _ => vec![],
            },
            pack_base_url: base,
            keep_folders: liste("keepFolders"),
            strict_folders: if self.cfg["strictFolders"].is_array() { liste("strictFolders") } else { vec!["mods".into()] },
            allowed_hashes: liste("allowedHashes"),
            archive_threshold: self.cfg["archiveThreshold"].as_f64().unwrap_or(0.3),
            concurrency: concurrency.max(1),
        })
    }

    pub fn instance(&self, id: &str) -> Option<Value> {
        self.instances().into_iter().find(|i| i["id"] == id)
    }

    pub fn connue(&self, id: &str) -> Result<Value, String> {
        self.instance(id).ok_or_else(|| "Instance inconnue".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filtres() {
        assert!(image_sure(Some(&json!("https://hubdurp.fr/a/b.png"))).is_string());
        assert!(image_sure(Some(&json!("img/elysium-logo.png"))).is_string());
        assert!(image_sure(Some(&json!("https://hubdurp.fr/a\").png"))).is_null());
        assert!(image_sure(Some(&json!("https://hubdurp.fr/é.png"))).is_null());
        assert!(image_sure(Some(&json!("file:///C:/x.png"))).is_null());
        assert!(couleur_sure(Some(&json!("#3D9bff"))).is_some());
        assert!(couleur_sure(Some(&json!("#3d9bff;x"))).is_none());
        assert!(degrade_sur(Some(&json!(["#000", "#fff"]))).is_some());
        assert!(degrade_sur(Some(&json!(["#000"]))).is_none());
        assert_eq!(cmp_version("0.1.58", "0.1.9"), 1);
    }
}
