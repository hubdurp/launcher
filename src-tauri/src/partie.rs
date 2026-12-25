//! Deroule d'une partie, porte de `playInstance` (src/main/main.js) : compte,
//! installation, lancement de la JVM, vigie, statut Discord, statistiques du
//! HUB, puis la fin de partie (temps de jeu, plantage, conseil).
//!
//! Les messages d'etat vers l'interface (`game:progress`, `game:event`) gardent
//! les memes noms et les memes champs que la version Electron.

use crate::commandes::{barre_des_taches, ctx, pack_notes, preflight, OptionsJeu, ACTIVITE};
use crate::etat::{self, Ctx};
use crate::install::{self, STEPS};
use crate::launch::{self, Compte, Signal};
use crate::magasin::{self, nombre_ou};
use crate::paths::layout;
use crate::progress::Suivi;
use crate::redact::redact;
use crate::{discord, guide, hub, journal, mods, net, PRINCIPALE};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;
use tauri::window::ProgressBarStatus;
use tauri::{AppHandle, Emitter, Manager};

pub struct EnCours {
    pub pid: u32,
    pub arret: Arc<tokio::sync::Notify>,
}

/// Le jeu qui tourne, s'il y en a un.
pub static EN_COURS: Mutex<Option<EnCours>> = Mutex::new(None);

/// Lignes du jeu qui annoncent sa fenetre : creation du rendu ou du moteur audio.
static FENETRE_PRETE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Backend library|OpenGL debug|Sound engine started|OpenAL initialized|Reloading ResourceManager").unwrap());

fn maintenant_ms() -> f64 {
    crate::mojang::now_ms() as f64
}

type Fin = Box<dyn FnOnce(&str) -> u128 + Send>;

/* ------------------------------------------------------- statut Discord */

static PRESENCE: OnceLock<discord::Presence> = OnceLock::new();
type Courante = Option<(Value, bool, f64)>;
static PRESENCE_ACTUELLE: Mutex<Courante> = Mutex::new(None);
static OUVERT_DEPUIS: OnceLock<f64> = OnceLock::new();

pub fn presence() -> &'static discord::Presence {
    PRESENCE.get_or_init(|| discord::creer(|m| journal::write("discord", &m)))
}

/// Partie en cours : le serveur. Sinon, launcher ouvert et joueur connecte :
/// « Hub du RP - Launcher ». `montrer_presence(None)` revient au launcher.
pub fn montrer_presence(courante: Courante) {
    let c = Ctx::lire(env!("CARGO_PKG_VERSION"));
    *PRESENCE_ACTUELLE.lock().unwrap() = courante.clone();
    let cfg = &c.cfg["discordPresence"];
    let app_id = courante.as_ref().and_then(|(i, _, _)| i["discordAppId"].as_str().filter(|s| !s.is_empty())).or_else(|| cfg["appId"].as_str().filter(|s| !s.is_empty())).map(String::from);
    let actif = c.store.get("discordPresence") != Some(&Value::Bool(false));
    let Some(app_id) = app_id.filter(|_| actif && c.logged_in()) else {
        presence().clear();
        return;
    };
    let boutons: Vec<Value> = cfg["buttons"].as_array().cloned().unwrap_or_default();
    let activite = match &courante {
        Some((i, jouer, depuis)) => discord::activity_for(i, *jouer, *depuis, &boutons),
        None => discord::launcher_activity(*OUVERT_DEPUIS.get_or_init(maintenant_ms), &cfg["logo"], &boutons),
    };
    presence().set(Some(&app_id), Some(activite));
}

pub fn remontrer_presence() {
    let c = PRESENCE_ACTUELLE.lock().unwrap().clone();
    montrer_presence(c);
}

/* ------------------------------------------------------- console du jeu */

/// Console du jeu en direct : les lignes sont regroupees toutes les demi-secondes,
/// le jeu en ecrit parfois des centaines d'un coup. Les jetons sont masques avant
/// de quitter le processus principal.
static CONSOLE: Mutex<(String, bool)> = Mutex::new((String::new(), false));

fn console_jeu(app: &AppHandle, texte: &str) {
    let mut g = CONSOLE.lock().unwrap();
    g.0.push_str(texte);
    if g.1 {
        return;
    }
    g.1 = true;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let lot = {
            let mut g = CONSOLE.lock().unwrap();
            g.1 = false;
            std::mem::take(&mut g.0)
        };
        let propre = redact(&lot);
        let u: Vec<u16> = propre.encode_utf16().collect();
        let fin = String::from_utf16_lossy(&u[u.len().saturating_sub(20000)..]);
        let _ = app.emit_to(PRINCIPALE, "game:event", json!({ "type": "console", "text": fin }));
    });
}

/* ------------------------------------------------------------ mods lanceur */

/// Mod du launcher : pose dans le dossier de donnees, seulement quand son
/// contenu a change, puis Fabric le charge par `fabric.addMods`, en plus du
/// modpack et sans y toucher. Il exige Minecraft 26.1 ou plus : sur une version
/// plus ancienne (1.21.11 de La Place Cachee), Fabric refuserait de demarrer.
const HUB_TITLE: &[u8] = include_bytes!("../../src/mods/hub-title.jar");

async fn launcher_mods(minecraft: &str) -> Vec<std::path::PathBuf> {
    // Comme parseInt : « 26.4-pre1 » vaut 26 et 4.
    let mut p = minecraft.split('.').map(|n| n.chars().take_while(char::is_ascii_digit).collect::<String>().parse::<i64>().unwrap_or(0));
    let (majeur, mineur) = (p.next().unwrap_or(0), p.next().unwrap_or(0));
    if majeur < 26 || (majeur == 26 && mineur < 1) {
        return vec![];
    }
    let cible = crate::paths::root_dir().join("launcher-mods").join("hub-title.jar");
    let a_jour = tokio::fs::read(&cible).await.map(|c| c == HUB_TITLE).unwrap_or(false);
    if !a_jour {
        if let Some(d) = cible.parent() {
            if tokio::fs::create_dir_all(d).await.is_err() {
                return vec![];
            }
        }
        // Sans le mod, le jeu se lance quand meme, avec le titre de Minecraft.
        if tokio::fs::write(&cible, HUB_TITLE).await.is_err() {
            return vec![];
        }
    }
    vec![cible]
}

/// Mods personnels du joueur, si le serveur les permet. Ceux que le modpack
/// fournit deja sont ecartes : Fabric refuserait de demarrer.
async fn custom_mods(id: &str, i: &install::Installe) -> Vec<std::path::PathBuf> {
    if !i.allow_custom_mods {
        return vec![];
    }
    let (jars, ecartes) = mods::launch_list(&i.paths.instance, Some(&i.custom_policy)).await;
    if !jars.is_empty() {
        journal::write("jeu", &format!("{} mod(s) personnel(s) charge(s) pour {id}", jars.len()));
    }
    for s in ecartes {
        journal::write("jeu", &format!("mod personnel ecarte : {s}"));
    }
    jars
}

/* ----------------------------------------------------------------- compte */

/* --------------------------------------------------------------- la partie */

#[derive(Default)]
struct Vigie {
    sid: Option<String>,
    attente: Vec<Signal>,
}

struct Fenetre {
    ouverte: AtomicBool,
    depuis: AtomicU64,
    debut: Mutex<Option<Fin>>,
    repli: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

pub async fn jouer(app: &AppHandle, opts: &OptionsJeu) -> Value {
    let c = ctx(app);
    let avant = async {
        let r = etat::reglages(&c);
        let cible = c.resolve(&opts.id, r["concurrency"].as_u64().unwrap_or(10) as usize)?;
        preflight()?;
        let instance = c.instance(&opts.id).unwrap_or_default();
        // Le compte suit l'instance.
        let Some(stored) = c.stored_for(&instance) else {
            return Err(if c.mode_de(&instance) == "microsoft" { "NEED_MICROSOFT".to_string() } else { "NEED_HUB".to_string() });
        };
        let joueur = crate::comptes::ready(&c, &stored).await?;
        let _ = magasin::set(&format!("lastAccount.{}", joueur.kind), Value::from(joueur.uuid.clone()));
        Ok::<_, String>((cible, joueur, instance))
    }
    .await;
    let (cible, joueur, instance) = match avant {
        Ok(x) => x,
        Err(e) => {
            journal::write("erreur", &format!("avant lancement de {} : {e}", opts.id));
            return json!({ "ok": false, "guide": guide::from_error(&e) });
        }
    };
    let id = opts.id.clone();
    let envoi = {
        let app = app.clone();
        let id = id.clone();
        move |canal: &str, mut p: Value| {
            p["instance"] = Value::from(id.clone());
            let _ = app.emit_to(PRINCIPALE, canal, p);
        }
    };
    let envoi = Arc::new(envoi);
    net::reset_downloads();
    net::set_speed_limit(nombre_ou(etat::reglages(&c).get("speedLimit"), 0.0) * 1024.0 * 1024.0);
    journal::write("jeu", &format!("lancement de {id}{}", if opts.repair { " (reparation)" } else { "" }));
    let total = journal::temps(&format!("preparation de {id}"));

    // Une ligne [temps] par etape : Java, bibliotheques, ressources, pack...
    let etape: Arc<Mutex<(Option<String>, Option<Fin>)>> = Arc::new(Mutex::new((None, None)));
    let note = Arc::new(AtomicBool::new(false));
    let suivi = {
        let (app2, envoi, etape, note) = (app.clone(), envoi.clone(), etape.clone(), note.clone());
        Suivi::new(&STEPS, move |p| {
            let label = p["label"].as_str().unwrap_or("").to_string();
            {
                let mut e = etape.lock().unwrap();
                if e.0.as_deref() != Some(label.as_str()) {
                    if let Some(f) = e.1.take() {
                        f("");
                    }
                    e.0 = Some(label.clone());
                    e.1 = Some(Box::new(journal::temps(&format!("  {label}"))));
                }
            }
            // Une connexion qui cale se note une fois, pas huit fois par seconde.
            let cale = p["stalled"] == true;
            if cale && !note.swap(true, Ordering::SeqCst) {
                journal::write("reseau", &format!("plus aucune donnee pendant « {label} »"));
            }
            if !cale {
                note.store(false, Ordering::SeqCst);
            }
            // Meme avancement sur l'icone de la barre des taches : on peut faire autre chose en attendant.
            let pct = p["percent"].as_f64();
            let mode = if cale {
                ProgressBarStatus::Paused
            } else if pct.is_none() {
                ProgressBarStatus::Indeterminate
            } else {
                ProgressBarStatus::Normal
            };
            barre_des_taches(&app2, (p["index"].as_f64().unwrap_or(0.0) + pct.unwrap_or(0.0) / 100.0) / (STEPS.len() as f64 + 1.0), mode);
            envoi("game:progress", p);
        })
    };

    // Greffes detectees sur le jeu. Une detection peut arriver avant que le HUB ait
    // donne l'identifiant de la partie : elle attend alors dans `attente`.
    let vigie = Arc::new(Mutex::new(Vigie::default()));
    let hub_url = c.cfg["auth"]["hubUrl"].as_str().unwrap_or("").to_string();
    let remonter = {
        let (vigie, hub_url) = (vigie.clone(), hub_url.clone());
        Arc::new(move |s: Signal| {
            let c = Ctx::lire(env!("CARGO_PKG_VERSION"));
            let Some(token) = c.hub_token().filter(|_| !c.mode_local()) else { return };
            let sid = {
                let mut v = vigie.lock().unwrap();
                match v.sid.clone() {
                    Some(sid) => sid,
                    None => {
                        v.attente.push(s);
                        return;
                    }
                }
            };
            let hub_url = hub_url.clone();
            tauri::async_runtime::spawn(async move {
                if !hub::report_signal(&hub_url, &token, &sid, &s).await {
                    journal::write("vigie", &format!("{} non transmis au HUB", s.id));
                }
            });
        })
    };
    let signaler: Arc<dyn Fn(Signal) + Send + Sync> = {
        let (remonter, id) = (remonter.clone(), id.clone());
        Arc::new(move |s: Signal| {
            // Le nom du compte Windows n'a rien a faire au HUB : seul le reste du chemin compte.
            static PROFIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([A-Za-z]:\\Users\\)[^\\]+").unwrap());
            let ligne = PROFIL.replace_all(&redact(&s.line), "${1}…").into_owned();
            journal::write("vigie", &format!("{id} : {} : {ligne}", s.id));
            remonter(Signal { line: ligne, ..s });
        })
    };

    let build_avant = etat::build_installe(&c, &layout(&id).root, &id).as_i64();
    let o = install::Options {
        concurrency: etat::reglages(&c)["concurrency"].as_u64().unwrap_or(10) as usize,
        repair: opts.repair,
        compte: Some(joueur.kind.clone()),
        note: Box::new(|n| journal::write("jeu", &n)),
    };
    let res = install::install(&cible, &suivi, &o).await;
    suivi.stop();
    barre_des_taches(app, -1.0, ProgressBarStatus::None);
    if let Some(f) = etape.lock().unwrap().1.take() {
        f(if res.is_err() { "interrompue" } else { "" });
    }
    let installe = match res {
        Ok(i) => i,
        Err(e) => {
            if net::downloads_cancelled() {
                net::reset_downloads();
                journal::write("jeu", &format!("installation de {id} annulee par le joueur"));
                return json!({ "ok": false, "annule": true });
            }
            journal::write("erreur", &format!("lancement de {id} : {}", e.message));
            let conseil = guide::from_error(&e.message);
            crate::zone::notifier(app, &format!("{} : préparation interrompue", instance["name"].as_str().unwrap_or(&id)), conseil["title"].as_str().unwrap_or(""), None);
            return json!({ "ok": false, "guide": conseil });
        }
    };
    total("");
    let _ = magasin::set(&format!("installed.{id}"), Value::Bool(true));
    // Quoi de neuf : les notes des publications que le joueur vient de recevoir.
    if let Some(b) = installe.build {
        let _ = magasin::set(&format!("installedBuild.{id}"), json!(b));
        let notes = pack_notes(&instance, build_avant, b);
        if !notes.is_empty() {
            envoi("game:event", json!({ "type": "whatsnew", "name": instance["name"], "build": b, "notes": notes }));
        }
    }
    // Une reparation repare, rien de plus : le joueur relance quand il veut. Lancer
    // dans la foulee surprenait, et masquait le resultat de la verification.
    if opts.repair {
        journal::write("jeu", &format!("reparation de {id} terminee"));
        let remplaces = installe.bilan["remplaces"].as_f64().unwrap_or(0.0);
        let corps = if remplaces > 0.0 { format!("{remplaces} fichier{} remplacé{}.", if remplaces > 1.0 { "s" } else { "" }, if remplaces > 1.0 { "s" } else { "" }) } else { "Tout était en ordre.".into() };
        crate::zone::notifier(app, &format!("{} : fichiers vérifiés", instance["name"].as_str().unwrap_or(&id)), &corps, Some(json!({ "instance": id })));
        return json!({ "ok": true, "repaired": true, "bilan": installe.bilan });
    }
    // « Installer » installe : le joueur lance quand il veut, comme apres une reparation.
    if opts.only {
        journal::write("jeu", &format!("installation de {id} terminee"));
        crate::zone::notifier(app, &format!("{} est installé", instance["name"].as_str().unwrap_or(&id)), "Tout est prêt : il ne reste qu\u{2019}à cliquer sur Jouer.", Some(json!({ "instance": id })));
        return json!({ "ok": true, "installed": true });
    }
    let _ = magasin::set(&format!("lastPlayed.{id}"), json!(crate::mojang::now_ms()));

    let c = ctx(app);
    let ram = etat::ram_pour(&c, &instance);
    if ram["propre"] == true {
        let plancher = if magasin::vrai(ram.get("plancher")) { ram["plancher"].to_string() } else { "aucun".into() };
        journal::write("jeu", &format!("memoire de {id} : {} Go (minimum {plancher})", ram["max"]));
    }
    // Distances, images par seconde et plein ecran choisis dans le launcher.
    // Seuls les reglages changes dans le launcher depuis le dernier lancement sont
    // reecrits : ceux modifies en jeu restent.
    let rj = etat::reglages_jeu(&c);
    let deja = c.store.get(&format!("optionsAppliquees.{id}")).cloned().unwrap_or(json!({}));
    match crate::options::apply_game_settings(&installe.paths.instance.join("options.txt"), &rj, &deja).await {
        Ok(Some(a)) => {
            let _ = magasin::set(&format!("optionsAppliquees.{id}"), Value::Object(a));
        }
        Ok(None) => {}
        Err(e) => journal::write("jeu", &format!("options.txt non modifie : {e}")),
    }
    let plein_ecran = rj["fullscreen"] == true;
    let taille = rj["width"].as_u64().filter(|w| *w > 0).zip(rj["height"].as_u64().filter(|h| *h > 0)).filter(|_| !plein_ecran);
    let mut add_mods = launcher_mods(instance["minecraft"].as_str().unwrap_or("")).await;
    add_mods.extend(custom_mods(&id, &installe).await);
    let lo = launch::Options {
        min_ram: ram["min"].as_f64(),
        max_ram: ram["max"].as_f64(),
        gc: rj["gc"].as_str().unwrap_or("g1").to_string(),
        width: taille.map(|(w, _)| w as u32),
        height: taille.map(|(_, h)| h as u32),
        add_mods,
        // « Elysium - 26.3 » plutot que « Minecraft* 26.3 » : on sait quel serveur
        // tourne, dans la barre des taches comme dans Alt+Tab.
        window_title: Some(format!("{} - {}", instance["name"].as_str().unwrap_or(""), instance["minecraft"].as_str().unwrap_or(""))),
        vigie: installe.vigie,
    };
    let args = launch::build_args(&installe.version, &installe.paths, &installe.asset_index_id, &installe.classpath, &joueur, &lo);

    // Etat de l'ouverture de la fenetre du jeu, partage avec la lecture de sa sortie.
    let fenetre = Arc::new(Fenetre { ouverte: AtomicBool::new(false), depuis: AtomicU64::new(0), debut: Mutex::new(None), repli: Mutex::new(None) });
    let fenetre_ouverte: Arc<dyn Fn(&str) + Send + Sync> = {
        let (app, fenetre, instance, id, envoi) = (app.clone(), fenetre.clone(), instance.clone(), id.clone(), envoi.clone());
        Arc::new(move |comment: &str| {
            if EN_COURS.lock().unwrap().is_none() || fenetre.ouverte.swap(true, Ordering::SeqCst) {
                return;
            }
            if let Some(r) = fenetre.repli.lock().unwrap().take() {
                r.abort();
            }
            barre_des_taches(&app, -1.0, ProgressBarStatus::None);
            if let Some(f) = fenetre.debut.lock().unwrap().take() {
                f(comment);
            }
            let depuis = crate::mojang::now_ms();
            fenetre.depuis.store(depuis, Ordering::SeqCst);
            *ACTIVITE.lock().unwrap() = Some(json!({ "id": id, "phase": "playing", "since": depuis }));
            envoi("game:event", json!({ "type": "window", "since": depuis }));
            montrer_presence(Some((instance.clone(), true, depuis as f64)));
            if etat::reglages_jeu(&ctx(&app))["surLancement"] != "garder" {
                if let Some(w) = app.get_webview_window(PRINCIPALE) {
                    let _ = w.minimize();
                }
            }
        })
    };

    let rappels = launch::Rappels {
        sur_log: {
            let (app, fo) = (app.clone(), fenetre_ouverte.clone());
            Arc::new(move |texte: String| {
                if FENETRE_PRETE.is_match(&texte) {
                    fo("vue dans le journal du jeu");
                }
                console_jeu(&app, &texte);
            })
        },
        // Greffe detectee sur le jeu (agent a chaud, debogueur...) : notee tout de
        // suite, pour qu'elle reste au journal meme si la triche s'efface ensuite.
        sur_signal: installe.vigie.then(|| signaler.clone()),
    };
    // La sortie du jeu est lue par des taches : il faut un runtime Tokio, ce que
    // le contexte des commandes asynchrones fournit deja.
    let lance = match launch::launch(&installe.java_bin, &installe.paths.instance, args, installe.vigie, rappels) {
        Ok(l) => l,
        Err(e) => {
            journal::write("erreur", &format!("lancement de {id} : {e}"));
            return json!({ "ok": false, "guide": guide::from_error(&net::texte_io(&e)) });
        }
    };

    let pid = lance.pid;
    *EN_COURS.lock().unwrap() = Some(EnCours { pid, arret: lance.arret.clone() });
    journal::write("jeu", &format!("processus {pid} demarre"));
    *ACTIVITE.lock().unwrap() = Some(json!({ "id": id, "phase": "starting", "since": crate::mojang::now_ms() }));
    envoi("game:event", json!({ "type": "started", "pid": pid }));
    // Courbes de la page du serveur : processeur et memoire du jeu, plafond de memoire compris.
    let ram_max = nombre_ou(etat::ram_pour(&ctx(app), &instance).get("max"), 0.0) * 1024f64.powi(3);
    let arret_mesures = crate::systeme::telemetrie(app, pid, id.clone(), ram_max);
    montrer_presence(Some((instance.clone(), false, maintenant_ms())));
    barre_des_taches(app, 1.0, ProgressBarStatus::Indeterminate);

    // Java met de dix secondes a une minute avant d'ouvrir sa fenetre. Le launcher
    // reste visible pendant ce temps (« Demarrage de Minecraft »), puis se range :
    // se reduire tout de suite donnait un ecran vide, comme si rien ne se passait.
    *fenetre.debut.lock().unwrap() = Some(Box::new(journal::temps("ouverture de la fenetre du jeu")));
    // Si aucune ligne connue ne passe (version future du jeu), on se range quand meme.
    {
        let fo = fenetre_ouverte.clone();
        *fenetre.repli.lock().unwrap() = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(45)).await;
            fo("delai de repli");
        }));
    }

    // Statistiques du serveur : la partie est signalee au HUB, confirmee toutes
    // les cinq minutes, fermee a la sortie. Sans reponse du HUB, rien ne change
    // pour le joueur.
    let token = c.hub_token().filter(|_| !c.mode_local());
    let partie: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let pouls: Arc<Mutex<Option<tauri::async_runtime::JoinHandle<()>>>> = Arc::new(Mutex::new(None));
    if let Some(t) = token.clone() {
        let (hub_url, id, vigie, partie, pouls, remonter) = (hub_url.clone(), id.clone(), vigie.clone(), partie.clone(), pouls.clone(), remonter.clone());
        // L'UUID du compte de jeu permet au serveur de retrouver la partie quand le joueur se connecte.
        let mut info = json!({ "launcherVersion": c.version, "build": instance.get("build").cloned().unwrap_or(Value::Null) });
        if installe.vigie {
            info["gameUuid"] = Value::from(joueur.uuid.clone());
        }
        tauri::async_runtime::spawn(async move {
            let Some(sid) = hub::start_session(&hub_url, &t, &id, info).await else { return };
            *partie.lock().unwrap() = Some(sid.clone());
            let attente: Vec<Signal> = {
                let mut v = vigie.lock().unwrap();
                v.sid = Some(sid.clone());
                std::mem::take(&mut v.attente)
            };
            for s in attente {
                remonter(s);
            }
            let (h, t2, s2) = (hub_url.clone(), t.clone(), sid.clone());
            *pouls.lock().unwrap() = Some(tauri::async_runtime::spawn(async move {
                let mut tic = tokio::time::interval(Duration::from_secs(300));
                // Au reveil du PC, une seule fois et non un rattrapage de toute la veille.
                tic.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                tic.tick().await;
                loop {
                    tic.tick().await;
                    hub::update_session(&h, &t2, &s2, "heartbeat").await;
                }
            }));
        });
    }

    // Nouvelle version du modpack publiee pendant la partie : preparee en fond.
    {
        let (id, cible, build, envoi, arret) = (id.clone(), cible.clone(), installe.build, envoi.clone(), arret_mesures.clone());
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(15 * 60)).await;
                if arret.load(Ordering::SeqCst) {
                    return;
                }
                match install::prepare_update(&cible, build, |n| journal::write("jeu", &n)).await {
                    Ok(Some((b, n))) if n > 0 => envoi("game:event", json!({ "type": "prepared", "build": b, "fichiers": n })),
                    Ok(_) => {}
                    Err(e) => journal::write("jeu", &format!("preparation de la mise a jour de {id} impossible : {}", e.message)),
                }
            }
        });
    }

    // A la sortie du jeu.
    let (app2, id2, fenetre2, partie2, pouls2) = (app.clone(), id.clone(), fenetre.clone(), partie.clone(), pouls.clone());
    let (envoi2, hub_url2, token2) = (envoi.clone(), hub_url.clone(), token.clone());
    let paths = installe.paths.clone();
    let allow_custom = installe.allow_custom_mods;
    let fin = lance.fin;
    tauri::async_runtime::spawn(async move {
        let Ok(r) = fin.await else { return };
        if let Some(p) = pouls2.lock().unwrap().take() {
            p.abort();
        }
        arret_mesures.store(true, Ordering::SeqCst);
        *EN_COURS.lock().unwrap() = None;
        *ACTIVITE.lock().unwrap() = None;
        barre_des_taches(&app2, -1.0, ProgressBarStatus::None);
        if let Some(r) = fenetre2.repli.lock().unwrap().take() {
            r.abort();
        }
        // Le jeu a pu s'arreter avant d'avoir ouvert sa fenetre : plus rien a chronometrer.
        fenetre2.debut.lock().unwrap().take();
        let sid = partie2.lock().unwrap().clone();
        if let (Some(sid), Some(t)) = (sid, token2) {
            let h = hub_url2.clone();
            tauri::async_runtime::spawn(async move { hub::update_session(&h, &t, &sid, "end").await });
        }
        montrer_presence(None);
        journal::write("jeu", &format!("fin du jeu, code {}{}", r.code.map(|c| c.to_string()).unwrap_or("null".into()), if r.crash.is_some() { ", rapport de plantage" } else { "" }));
        let en_jeu_depuis = fenetre2.depuis.load(Ordering::SeqCst);
        let c = ctx(&app2);
        if en_jeu_depuis > 0 {
            let duree = (crate::mojang::now_ms() - en_jeu_depuis) as f64;
            let _ = magasin::set(&format!("playtime.{id2}"), magasin::num(nombre_ou(c.store.get(&format!("playtime.{id2}")), 0.0) + duree));
            let st = c.store.get(&format!("stats.{id2}")).cloned().unwrap_or(json!({}));
            let premiere = if magasin::vrai(st.get("premiere")) { st["premiere"].clone() } else { json!(en_jeu_depuis) };
            let _ = magasin::set(&format!("stats.{id2}"), json!({ "sessions": magasin::num(nombre_ou(st.get("sessions"), 0.0) + 1.0), "record": magasin::num(nombre_ou(st.get("record"), 0.0).max(duree)), "premiere": premiere }));
        }
        let c = ctx(&app2);
        let bilan = json!({ "playtime": nombre_ou(c.store.get(&format!("playtime.{id2}")), 0.0), "lastPlayed": nombre_ou(c.store.get(&format!("lastPlayed.{id2}")), 0.0) });
        // Les mods personnels actifs : un plantage qui les designe se regle sans l'equipe du serveur.
        let perso: Vec<(String, String)> = if allow_custom {
            mods::list_custom(&paths.instance, None).await.into_iter().filter(|m| m["enabled"] == true && magasin::vrai(m.get("id"))).map(|m| (m["id"].as_str().unwrap_or("").to_string(), m["name"].as_str().unwrap_or("").to_string())).collect()
        } else {
            vec![]
        };
        let conseil = guide::from_crash(r.crash.as_deref().or(r.tail.as_deref()).unwrap_or(""), &perso).unwrap_or(Value::Null);
        let mut evt = if let Some(crash) = &r.crash {
            // Masque avant ecriture : ce fichier finit souvent colle sur Discord.
            let rapport = redact(crash);
            let fichier = paths.logs.join(format!("crash-{}.txt", crate::mojang::now_ms()));
            let _ = tokio::fs::create_dir_all(&paths.logs).await;
            let _ = tokio::fs::write(&fichier, &rapport).await;
            json!({ "type": "crash", "report": rapport, "guide": conseil, "file": fichier.to_string_lossy() })
        } else {
            json!({ "type": "exit", "code": r.code, "tail": redact(r.tail.as_deref().unwrap_or("")), "guide": conseil })
        };
        for (k, v) in bilan.as_object().unwrap() {
            evt[k] = v.clone();
        }
        envoi2("game:event", evt);
        if let Some(w) = app2.get_webview_window(PRINCIPALE) {
            let _ = w.unminimize();
        }
        // Mise a jour du launcher prete et partie quittee normalement : on l'installe
        // tout de suite. Apres un plantage, le joueur doit d'abord lire ce qui s'est passe.
        if r.crash.is_none() && r.code == Some(0) && crate::maj::pret_a_installer(&app2) {
            journal::write("maj", "installation de la mise a jour a la sortie du jeu");
            tokio::time::sleep(std::time::Duration::from_secs(4)).await;
            if EN_COURS.lock().unwrap().is_none() && ACTIVITE.lock().unwrap().is_none() {
                let _ = crate::maj::installer(&app2);
            }
        }
    });

    json!({ "ok": true, "pid": pid })
}
