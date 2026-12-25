//! Portage de `src/core/launch.js` : arguments de la JVM, environnement du jeu,
//! veille des messages que seule la JVM ecrit quand quelque chose s'est greffe
//! dessus, et lancement du processus.
//!
//! Les arguments sont ceux d'Electron, dans le meme ordre. Seul l'agent
//! authlib manque : il ne sert qu'aux comptes de jeu du HUB, fermes par
//! `auth.premiumOnly` (voir `install.rs`).

use crate::rules::flatten_args;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

const LAUNCHER_NAME: &str = "launcher";
const LAUNCHER_VERSION: &str = "0.1.0";

#[cfg(windows)]
const SEP: &str = ";";
#[cfg(not(windows))]
const SEP: &str = ":";

/// Chemins comme Node les ecrit : `path.join` rend des antislashs sous Windows.
/// Fabric compare les chemins du classpath entre eux : un melange `\` et `/`
/// le ferait croire a deux fichiers differents.
fn norm(p: &Path) -> String {
    let s = p.to_string_lossy().into_owned();
    if cfg!(windows) { s.replace('/', "\\") } else { s }
}

/// Tout nombre s'ecrit comme en JavaScript : `6` et non `6.0`.
fn js_nombre(x: f64) -> String {
    if x.fract() == 0.0 && x.abs() < 1e15 { format!("{}", x as i64) } else { format!("{x}") }
}

#[derive(Clone)]
pub struct Compte {
    pub username: String,
    pub uuid: String,
    pub access_token: String,
    pub xuid: Option<String>,
    pub client_id: Option<String>,
    pub kind: String,
}

#[derive(Clone, Default)]
pub struct Options {
    pub min_ram: Option<f64>,
    pub max_ram: Option<f64>,
    pub gc: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub add_mods: Vec<PathBuf>,
    pub window_title: Option<String>,
    pub vigie: bool,
}

/// Substitue les ${placeholders} des metadonnees Mojang. Tout ce que le jeu
/// recoit passe par la : rien n'est concatene a la main.
pub fn substitute(args: &[String], vars: &Map<String, Value>) -> Vec<String> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$\{([A-Za-z0-9_]+)\}").unwrap());
    args.iter()
        .map(|a| {
            RE.replace_all(a, |c: &regex::Captures| match vars.get(&c[1]) {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => c[0].to_string(),
                Some(v) => v.to_string(),
            })
            .into_owned()
        })
        .collect()
}

pub fn build_args(version: &Value, paths: &crate::paths::Chemins, asset_index_id: &str, classpath: &[PathBuf], compte: &Compte, o: &Options) -> Vec<String> {
    let mut vars = Map::new();
    let mut v = |k: &str, x: Value| {
        vars.insert(k.into(), x);
    };
    v("auth_player_name", json!(compte.username));
    v("auth_uuid", json!(compte.uuid));
    v("auth_access_token", json!(compte.access_token));
    v("auth_xuid", json!(compte.xuid.clone().filter(|x| !x.is_empty()).unwrap_or("0".into())));
    v("clientid", json!(compte.client_id.clone().filter(|x| !x.is_empty()).unwrap_or("0".into())));
    v("user_type", json!(if compte.kind.is_empty() { "msa" } else { &compte.kind }));
    v("version_name", version["id"].clone());
    v("version_type", json!("release"));
    v("game_directory", json!(norm(&paths.instance)));
    v("assets_root", json!(norm(&paths.assets)));
    v("assets_index_name", json!(asset_index_id));
    v("natives_directory", json!(norm(&paths.natives)));
    v("launcher_name", json!(LAUNCHER_NAME));
    v("launcher_version", json!(LAUNCHER_VERSION));
    v("classpath", json!(classpath.iter().map(|p| norm(p)).collect::<Vec<_>>().join(SEP)));
    v("resolution_width", json!(o.width.filter(|w| *w > 0).unwrap_or(1280)));
    v("resolution_height", json!(o.height.filter(|h| *h > 0).unwrap_or(720)));

    let mut features = Map::new();
    features.insert("has_custom_resolution".into(), json!(o.width.is_some_and(|w| w > 0) && o.height.is_some_and(|h| h > 0)));
    features.insert("is_demo_user".into(), json!(false));
    features.insert("has_quick_plays_support".into(), json!(false));

    let memoire = [format!("-Xms{}G", js_nombre(o.min_ram.filter(|r| *r != 0.0).unwrap_or(2.0))), format!("-Xmx{}G", js_nombre(o.max_ram.filter(|r| *r != 0.0).unwrap_or(6.0)))];
    // G1 reste le meilleur compromis pour un client moddé : pauses courtes, heap stable.
    // ZGC, au choix du joueur, lisse encore les saccades a partir de 8 Go.
    let java_version = version["javaVersion"]["majorVersion"].as_f64().filter(|v| *v != 0.0).unwrap_or(21.0);
    let gc: Vec<String> = if o.gc == "zgc" {
        let mut g = vec!["-XX:+UseZGC".to_string()];
        if java_version < 23.0 {
            g.push("-XX:+ZGenerational".into());
        }
        g
    } else {
        ["-XX:+UnlockExperimentalVMOptions", "-XX:+UseG1GC", "-XX:G1NewSizePercent=20", "-XX:G1ReservePercent=20", "-XX:MaxGCPauseMillis=50", "-XX:G1HeapRegionSize=32M"].map(String::from).to_vec()
    };

    // Ferme l'injection a chaud : sans ces deux options, n'importe quel programme
    // peut s'attacher a la JVM du jeu et y charger un agent qui reecrit les classes
    // en cours de partie. La vigie du core verifie que ces options sont bien la.
    // EnableDynamicAgentLoading n'existe qu'a partir de Java 21 : une JVM plus
    // ancienne refuse de demarrer sur une option qu'elle ne connait pas.
    let mut anti_attach = vec![];
    if o.vigie {
        anti_attach.push("-XX:+DisableAttachMechanism".to_string());
        if java_version >= 21.0 {
            anti_attach.push("-XX:-EnableDynamicAgentLoading".into());
        }
    }

    // Mods propres au launcher, charges a cote du modpack sans le toucher, et
    // titre de la fenetre qu'ils appliquent. Encode en URL : la ligne de commande
    // de Windows passe par la page de code du systeme, ou les accents se perdent.
    let mut hub = vec![];
    if !o.add_mods.is_empty() {
        hub.push(format!("-Dfabric.addMods={}", o.add_mods.iter().map(|p| norm(p)).collect::<Vec<_>>().join(SEP)));
    }
    if let Some(t) = o.window_title.as_ref().filter(|t| !t.is_empty()) {
        // encodeURIComponent laisse intacts A-Z a-z 0-9 - _ . ! ~ * ' ( )
        const GARDES: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~').remove(b'*').remove(b'\'').remove(b'(').remove(b')');
        hub.push(format!("-Dhubdurp.windowTitle={}", utf8_percent_encode(t, GARDES)));
    }

    let jvm = substitute(&flatten_args(version["arguments"].get("jvm"), &features), &vars);
    let jeu = substitute(&flatten_args(version["arguments"].get("game"), &features), &vars);
    let mut out: Vec<String> = vec![];
    out.extend(memoire);
    out.extend(gc);
    out.extend(anti_attach);
    out.extend(hub);
    out.extend(jvm);
    out.push(version["mainClass"].as_str().unwrap_or("undefined").to_string());
    out.extend(jeu);
    out
}

// La JVM lit ces variables en plus de sa ligne de commande : y glisser un
// -javaagent suffirait a charger une triche au demarrage sans toucher au launcher.
const ENV_JAVA: [&str; 3] = ["JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS"];

/// Environnement du jeu sans les variables d'options Java. La comparaison ignore
/// la casse : sous Windows, Java_Tool_Options est la meme variable.
pub fn game_env(env: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    env.into_iter().filter(|(k, _)| !ENV_JAVA.contains(&k.to_uppercase().as_str())).collect()
}

/// Messages que seule la JVM ecrit, et seulement quand quelque chose s'est
/// greffe sur le jeu. Avec les options et l'environnement ci-dessus, aucun ne
/// doit jamais apparaitre : un seul suffit a dire que le jeu n'est plus dans
/// l'etat lance.
///
/// Ancres en debut de ligne : le journal de Minecraft prefixe chaque ligne par
/// [heure] [thread/NIVEAU], tchat compris. Un joueur qui ecrit ces phrases dans
/// le tchat ne peut donc pas faire signaler les autres.
static SIGNAUX: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    [
        // JEP 451 : agent Java ou JVMTI charge a chaud par l'Attach API.
        ("agent-dynamique", r"^WARNING: A (?:Java|JVM TI) agent has been loaded dynamically"),
        // Options lues dans l'environnement malgre le filtrage de game_env().
        ("options-environnement", r"^(?:NOTE: )?Picked up (?:JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS)"),
        // Debogueur JDWP : permet de lire et modifier n'importe quelle valeur du jeu.
        ("debogueur", r"^Listening for transport [A-Za-z0-9_]+ at address"),
    ]
    .into_iter()
    .map(|(id, re)| (id, Regex::new(re).unwrap()))
    .collect()
});

#[derive(Clone, Debug, PartialEq)]
pub struct Signal {
    pub id: String,
    pub line: String,
    pub at: u64,
}

fn tronque_utf16(s: &str, n: usize) -> String {
    let u: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&u)
}

/// Lit la sortie du jeu ligne par ligne, en recollant les lignes coupees entre
/// deux paquets, et signale chaque type de message une seule fois.
#[derive(Default)]
pub struct Veilleur {
    reste: String,
    vus: HashSet<&'static str>,
    pub trouves: Vec<Signal>,
}

impl Veilleur {
    fn verifie(&mut self, ligne: &str, sur_signal: &Option<Arc<dyn Fn(Signal) + Send + Sync>>) {
        for (id, re) in SIGNAUX.iter() {
            if self.vus.contains(id) || !re.is_match(ligne) {
                continue;
            }
            self.vus.insert(id);
            let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
            let s = Signal { id: (*id).into(), line: tronque_utf16(ligne, 300), at };
            self.trouves.push(s.clone());
            if let Some(f) = sur_signal {
                f(s);
            }
        }
    }

    pub fn feed(&mut self, texte: &str, sur_signal: &Option<Arc<dyn Fn(Signal) + Send + Sync>>) {
        let tout = format!("{}{texte}", self.reste);
        let mut lignes: Vec<&str> = tout.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
        // `split(/\r?\n/)` : le dernier morceau n'a pas de fin de ligne.
        let dernier = lignes.pop().unwrap_or("").to_string();
        // Une ligne sans fin ne doit pas grossir sans limite.
        self.reste = if dernier.encode_utf16().count() > 4096 {
            let u: Vec<u16> = dernier.encode_utf16().collect();
            String::from_utf16_lossy(&u[u.len() - 4096..])
        } else {
            dernier
        };
        for l in lignes {
            self.verifie(l, sur_signal);
        }
    }

    pub fn flush(&mut self, sur_signal: &Option<Arc<dyn Fn(Signal) + Send + Sync>>) {
        let r = std::mem::take(&mut self.reste);
        if !r.is_empty() {
            self.verifie(&r, sur_signal);
        }
    }
}

pub struct Resultat {
    pub code: Option<i32>,
    pub signals: Vec<Signal>,
    pub crash: Option<String>,
    pub explanation: Option<String>,
    /// Sans crash report exploitable, les dernieres lignes valent mieux que rien.
    pub tail: Option<String>,
}

pub struct Lance {
    pub pid: u32,
    pub fin: tokio::sync::oneshot::Receiver<Resultat>,
    pub arret: Arc<tokio::sync::Notify>,
    pub args: Vec<String>,
}

#[derive(Default)]
struct Sortie {
    crash: Option<String>,
    capture: bool,
    tail: VecDeque<String>,
}

pub struct Rappels {
    pub sur_log: Arc<dyn Fn(String) + Send + Sync>,
    pub sur_signal: Option<Arc<dyn Fn(Signal) + Send + Sync>>,
}

/// Lance le jeu et surveille sa sortie. Le crash report est capture au vol :
/// c'est ce qui evite au joueur d'aller chercher un fichier dans %APPDATA%.
pub fn launch(java_bin: &Path, cwd: &Path, args: Vec<String>, vigie: bool, rappels: Rappels) -> std::io::Result<Lance> {
    let mut c = tokio::process::Command::new(java_bin);
    c.args(&args).current_dir(cwd).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    // Hors vigie, l'environnement du joueur passe tel quel, comme avant.
    #[cfg(not(target_os = "linux"))]
    let env = || std::env::vars_os();
    // Le jeu ne doit pas heriter des bibliotheques de l'AppImage.
    #[cfg(target_os = "linux")]
    let env = crate::linux::env_propre;
    #[cfg(target_os = "linux")]
    c.env_clear().envs(env());
    if vigie {
        c.env_clear().envs(game_env(env().into_iter().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))));
    }
    // Pas de fenetre de console derriere le jeu ; sa propre fenetre n'en depend pas.
    #[cfg(windows)]
    c.creation_flags(0x0800_0000);
    let mut enfant = c.spawn()?;
    let pid = enfant.id().unwrap_or(0);
    let sortie = Arc::new(Mutex::new(Sortie::default()));
    let (out, err) = (enfant.stdout.take().unwrap(), enfant.stderr.take().unwrap());
    let sur_signal = rappels.sur_signal.clone();

    // Les avertissements de la JVM sortent sur stderr, l'annonce de JDWP sur stdout :
    // chaque flux a son propre veilleur pour ne pas recoller deux flux entre eux.
    let lecteur = |mut flux: Box<dyn tokio::io::AsyncRead + Unpin + Send>, sortie: Arc<Mutex<Sortie>>, sur_log: Arc<dyn Fn(String) + Send + Sync>, sur_signal: Option<Arc<dyn Fn(Signal) + Send + Sync>>| {
        tauri::async_runtime::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut veilleur = Veilleur::default();
            let mut b = vec![0u8; 16384];
            while let Ok(n) = flux.read(&mut b).await {
                if n == 0 {
                    break;
                }
                let texte = String::from_utf8_lossy(&b[..n]).into_owned();
                veilleur.feed(&texte, &sur_signal);
                {
                    let mut s = sortie.lock().unwrap();
                    for ligne in texte.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
                        s.tail.push_back(ligne.to_string());
                        if s.tail.len() > 200 {
                            s.tail.pop_front();
                        }
                        if ligne.contains("---- Minecraft Crash Report ----") {
                            s.capture = true;
                            s.crash = Some(String::new());
                        }
                        if s.capture {
                            if let Some(c) = s.crash.as_mut() {
                                c.push_str(ligne);
                                c.push('\n');
                            }
                        }
                    }
                }
                sur_log(texte);
            }
            veilleur.flush(&sur_signal);
            veilleur.trouves
        })
    };
    let l1 = lecteur(Box::new(out), sortie.clone(), rappels.sur_log.clone(), sur_signal.clone());
    let l2 = lecteur(Box::new(err), sortie.clone(), rappels.sur_log.clone(), sur_signal);

    let arret = Arc::new(tokio::sync::Notify::new());
    let (tx, rx) = tokio::sync::oneshot::channel();
    let a2 = arret.clone();
    tauri::async_runtime::spawn(async move {
        // Node rend `code === null` pour un processus tue : TerminateProcess donne 1 ici.
        let mut tue = false;
        let statut = tokio::select! {
            s = enfant.wait() => s,
            _ = a2.notified() => {
                tue = true;
                let _ = enfant.kill().await;
                enfant.wait().await
            }
        };
        // Les flux se vident apres la sortie : le rapport de plantage arrive en entier.
        let (s1, s2) = tokio::join!(
            async { tokio::time::timeout(std::time::Duration::from_secs(3), l1).await },
            async { tokio::time::timeout(std::time::Duration::from_secs(3), l2).await }
        );
        let mut signals = vec![];
        for s in [s1, s2].into_iter().flatten().flatten() {
            signals.extend(s);
        }
        let s = sortie.lock().unwrap();
        let tail = if s.crash.is_some() { None } else { Some(s.tail.iter().cloned().collect::<Vec<_>>().join("\n")) };
        let _ = tx.send(Resultat { code: statut.ok().and_then(|s| s.code()).filter(|_| !tue), signals, explanation: explain(s.crash.as_deref()), crash: s.crash.clone(), tail });
    });
    Ok(Lance { pid, fin: rx, arret, args })
}

/// Certains crashs ont une cause connue que leur message ne laisse pas deviner.
/// Les traduire ici evite de relire une pile d'appels Java pour rien.
pub fn explain(crash: Option<&str>) -> Option<String> {
    let crash = crash.filter(|c| !c.is_empty())?;
    if crash.contains("trying to load net.fabricmc.loader.impl.FabricLoaderImpl from target class loader") {
        return Some("Fabric n'a pas reconnu ses propres bibliotheques dans le classpath. Cela arrive quand le dossier de donnees est redirige par un conteneur (application empaquetee MSIX, Flatpak, Snap) : le meme fichier existe alors sous deux chemins. Definir LAUNCHER_DATA_DIR vers un dossier hors de %APPDATA%, ou lancer le launcher hors de ce conteneur.".into());
    }
    if crash.contains("java.lang.OutOfMemoryError") {
        return Some("Memoire insuffisante : augmenter la memoire allouee dans les parametres.".into());
    }
    static GPU: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)Failed to (create|initialize) (OpenGL|GLFW|SDL)|No OpenGL context|Pixel format not accelerated").unwrap());
    if GPU.is_match(crash) {
        return Some("Le pilote graphique a refuse de demarrer le rendu : mettre a jour le pilote, ou verifier que le jeu utilise bien la carte dediee.".into());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compte() -> Compte {
        Compte { username: "Joueur".into(), uuid: "u".into(), access_token: "tok".into(), xuid: None, client_id: None, kind: "msa".into() }
    }

    #[test]
    fn arguments() {
        let version = json!({ "id": "26.3", "mainClass": "M", "javaVersion": { "majorVersion": 25 },
            "arguments": { "jvm": ["-cp", "${classpath}"], "game": ["--username", "${auth_player_name}", { "rules": [{ "action": "allow", "features": { "has_custom_resolution": true } }], "value": ["--width", "${resolution_width}"] }] } });
        let p = crate::paths::layout("t");
        let o = Options { vigie: true, window_title: Some("Prison Civ - 26.3".into()), add_mods: vec![PathBuf::from("a.jar"), PathBuf::from("b.jar")], ..Default::default() };
        let a = build_args(&version, &p, "idx", &[PathBuf::from("x.jar")], &compte(), &o);
        assert_eq!(&a[..2], ["-Xms2G", "-Xmx6G"]);
        assert!(a.contains(&"-XX:+DisableAttachMechanism".to_string()) && a.contains(&"-XX:-EnableDynamicAgentLoading".to_string()));
        assert!(a.contains(&format!("-Dfabric.addMods=a.jar{SEP}b.jar")));
        assert!(a.contains(&"-Dhubdurp.windowTitle=Prison%20Civ%20-%2026.3".to_string()));
        let i = a.iter().position(|x| x == "M").unwrap();
        assert_eq!(&a[i + 1..], ["--username", "Joueur"]);
        // Java 17 : l'option inconnue de la JVM n'est pas envoyee.
        let v17 = json!({ "id": "1", "mainClass": "M", "javaVersion": { "majorVersion": 17 }, "arguments": {} });
        let a = build_args(&v17, &p, "i", &[], &compte(), &Options { vigie: true, gc: "zgc".into(), max_ram: Some(4.0), ..Default::default() });
        assert!(a.contains(&"-XX:+DisableAttachMechanism".to_string()) && !a.contains(&"-XX:-EnableDynamicAgentLoading".to_string()));
        assert!(a.contains(&"-XX:+UseZGC".to_string()) && a.contains(&"-XX:+ZGenerational".to_string()) && a.contains(&"-Xmx4G".to_string()));
    }

    #[test]
    fn environnement() {
        let e = game_env([("Java_Tool_Options".to_string(), "x".to_string()), ("PATH".into(), "p".into()), ("JDK_JAVA_OPTIONS".into(), "y".into())]);
        assert_eq!(e, vec![("PATH".to_string(), "p".to_string())]);
    }

    #[test]
    fn signaux() {
        let vus: Arc<Mutex<Vec<Signal>>> = Default::default();
        let v2 = vus.clone();
        let f: Option<Arc<dyn Fn(Signal) + Send + Sync>> = Some(Arc::new(move |s| v2.lock().unwrap().push(s)));
        let mut w = Veilleur::default();
        // Ligne coupee entre deux paquets, signal annonce une seule fois.
        w.feed("WARNING: A Java agent has been lo", &f);
        w.feed("aded dynamically (x.jar)\nWARNING: A Java agent has been loaded dynamically (y)\n", &f);
        // Ancre en debut de ligne : un message de tchat ne declenche rien.
        w.feed("[12:00:00] [Server thread/INFO]: <x> Listening for transport dt_socket at address: 1\n", &f);
        w.feed("Listening for transport dt_socket at address: 5005", &f);
        w.flush(&f);
        let ids: Vec<String> = vus.lock().unwrap().iter().map(|s| s.id.clone()).collect();
        assert_eq!(ids, ["agent-dynamique", "debogueur"]);
    }

    #[test]
    fn crash() {
        assert!(explain(Some("java.lang.OutOfMemoryError: Java heap space")).is_some());
        assert!(explain(None).is_none());
    }

    /// Vrai lancement d'une JVM : `JAVA_ESSAI` donne le chemin de java.exe. Sans lui, le test ne fait rien.
    #[test]
    fn jvm_reelle() {
        let Ok(java) = std::env::var("JAVA_ESSAI") else { return };
        let vus: Arc<Mutex<Vec<Signal>>> = Default::default();
        let v2 = vus.clone();
        let sortie: Arc<Mutex<String>> = Default::default();
        let s2 = sortie.clone();
        let r = Rappels { sur_log: Arc::new(move |t| s2.lock().unwrap().push_str(&t)), sur_signal: Some(Arc::new(move |s| v2.lock().unwrap().push(s))) };
        let args = vec!["-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:0".to_string(), "-version".into()];
        let res = tauri::async_runtime::block_on(async move {
            let l = launch(Path::new(&java), Path::new("."), args, true, r).unwrap();
            l.fin.await.unwrap()
        });
        assert_eq!(res.code, Some(0));
        assert_eq!(vus.lock().unwrap().iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["debogueur"]);
        assert!(sortie.lock().unwrap().contains("openjdk"));
    }
}
