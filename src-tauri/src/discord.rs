//! Portage de `src/core/discord.js` : statut Discord (« Rich Presence »). Le
//! profil du joueur affiche le serveur sur lequel il joue, avec son logo et
//! depuis combien de temps.
//!
//! Sans dependance : le client Discord ecoute sur un tube local (`discord-ipc-0`
//! a `9`). Chaque trame = operation (u32 LE), longueur (u32 LE), puis du JSON.
//! Operation 0 : poignee de main avec l'identifiant de l'application ; 1 :
//! commande (SET_ACTIVITY) ; 2 : fermeture.
//!
//! Tout echec est silencieux : Discord ferme, absent ou qui redemarre ne doit
//! jamais gener le lancement. Le statut voulu est garde, et repose des que
//! Discord revient (nouvel essai toutes les 20 s tant qu'il y a quelque chose a
//! montrer).

use serde_json::{json, Map, Value};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::sync::mpsc;
use tokio::time::Instant;

const REESSAI: Duration = Duration::from_secs(20);

trait Duplex: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Duplex for T {}
type Flux = Box<dyn Duplex>;

pub fn trame(op: u32, data: &Value) -> Vec<u8> {
    let json = serde_json::to_vec(data).unwrap_or_default();
    let mut v = op.to_le_bytes().to_vec();
    v.extend((json.len() as u32).to_le_bytes());
    v.extend(json);
    v
}

/// Premier tube qui repond, ou rien.
async fn connecter() -> Option<Flux> {
    for n in 0..=9 {
        #[cfg(windows)]
        {
            if let Ok(c) = tokio::net::windows::named_pipe::ClientOptions::new().open(format!(r"\\.\pipe\discord-ipc-{n}")) {
                return Some(Box::new(c));
            }
        }
        #[cfg(not(windows))]
        {
            let dir = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty())).unwrap_or("/tmp".into());
            if let Ok(c) = tokio::net::UnixStream::connect(format!("{}/discord-ipc-{n}", dir.trim_end_matches('/'))).await {
                return Some(Box::new(c));
            }
        }
    }
    None
}

enum Cmd {
    Regler(String, Value),
    Effacer,
    Fin,
}

/// Une connexion par application : changer de serveur peut changer
/// d'application (« Joue a Everglades » plutot que « Joue a Hub du RP »).
pub struct Presence {
    tx: mpsc::UnboundedSender<Cmd>,
}

impl Presence {
    /// Statut a montrer ; sans identifiant ou sans activite, il s'efface.
    pub fn set(&self, id: Option<&str>, activite: Option<Value>) {
        let _ = match (id, activite) {
            (Some(i), Some(a)) if !i.is_empty() => self.tx.send(Cmd::Regler(i.to_string(), a)),
            _ => self.tx.send(Cmd::Effacer),
        };
    }
    pub fn clear(&self) {
        let _ = self.tx.send(Cmd::Effacer);
    }
    pub fn dispose(&self) {
        let _ = self.tx.send(Cmd::Fin);
    }
}

pub fn creer(log: impl Fn(String) + Send + 'static) -> Presence {
    let (tx, rx) = mpsc::unbounded_channel();
    tauri::async_runtime::spawn(boucle(rx, log));
    Presence { tx }
}

#[derive(Default)]
struct S {
    voulu: Option<(String, Value)>,
    app: Option<String>,
    rd: Option<ReadHalf<Flux>>,
    wr: Option<WriteHalf<Flux>>,
    pret: bool,
    nonce: u64,
    tampon: Vec<u8>,
    reessai: Option<Instant>,
}

async fn lire(rd: &mut Option<ReadHalf<Flux>>) -> Option<Vec<u8>> {
    match rd {
        None => std::future::pending().await,
        Some(r) => {
            let mut b = [0u8; 4096];
            match r.read(&mut b).await {
                Ok(n) if n > 0 => Some(b[..n].to_vec()),
                _ => None,
            }
        }
    }
}

async fn fermer(s: &mut S) {
    s.pret = false;
    s.app = None;
    s.tampon.clear();
    if let Some(mut w) = s.wr.take() {
        let _ = w.write_all(&trame(2, &json!({}))).await;
        let _ = w.shutdown().await;
    }
    s.rd = None;
}

async fn envoyer(s: &mut S) {
    if !s.pret {
        return;
    }
    let activite = s.voulu.as_ref().map(|v| v.1.clone()).unwrap_or(Value::Null);
    s.nonce += 1;
    let t = trame(1, &json!({ "cmd": "SET_ACTIVITY", "args": { "pid": std::process::id(), "activity": activite }, "nonce": s.nonce.to_string() }));
    if let Some(w) = s.wr.as_mut() {
        let _ = w.write_all(&t).await;
    }
}

async fn sync(s: &mut S) {
    s.reessai = None;
    let Some((cible, _)) = s.voulu.clone() else {
        fermer(s).await;
        return;
    };
    if s.wr.is_some() && s.app.as_deref() == Some(cible.as_str()) {
        envoyer(s).await;
        return;
    }
    fermer(s).await;
    let Some(flux) = connecter().await else {
        s.reessai = Some(Instant::now() + REESSAI);
        return;
    };
    let (r, mut w) = tokio::io::split(flux);
    let _ = w.write_all(&trame(0, &json!({ "v": 1, "client_id": cible }))).await;
    s.rd = Some(r);
    s.wr = Some(w);
    s.app = Some(cible);
}

enum Ev {
    Cmd(Option<Cmd>),
    Minuterie,
    Donnees(Option<Vec<u8>>),
}

async fn boucle(mut rx: mpsc::UnboundedReceiver<Cmd>, log: impl Fn(String)) {
    let mut s = S::default();
    loop {
        let attente = async {
            match s.reessai {
                Some(t) => tokio::time::sleep_until(t).await,
                None => std::future::pending().await,
            }
        };
        let ev = tokio::select! {
            c = rx.recv() => Ev::Cmd(c),
            _ = attente => Ev::Minuterie,
            d = lire(&mut s.rd) => Ev::Donnees(d),
        };
        match ev {
            Ev::Cmd(Some(Cmd::Regler(id, a))) => {
                s.voulu = Some((id, a));
                sync(&mut s).await;
            }
            Ev::Cmd(Some(Cmd::Effacer)) => {
                s.voulu = None;
                sync(&mut s).await;
            }
            Ev::Cmd(Some(Cmd::Fin)) | Ev::Cmd(None) => {
                s.voulu = None;
                s.reessai = None;
                fermer(&mut s).await;
                return;
            }
            Ev::Minuterie => sync(&mut s).await,
            Ev::Donnees(None) => {
                s.rd = None;
                s.wr = None;
                s.pret = false;
                s.app = None;
                s.tampon.clear();
                if s.voulu.is_some() {
                    s.reessai = Some(Instant::now() + REESSAI);
                }
            }
            Ev::Donnees(Some(d)) => {
                s.tampon.extend(d);
                while s.tampon.len() >= 8 {
                    let long = u32::from_le_bytes(s.tampon[4..8].try_into().unwrap()) as usize;
                    if s.tampon.len() < 8 + long {
                        break;
                    }
                    let op = u32::from_le_bytes(s.tampon[0..4].try_into().unwrap());
                    let msg: Option<Value> = serde_json::from_slice(&s.tampon[8..8 + long]).ok();
                    s.tampon.drain(..8 + long);
                    let m = msg.unwrap_or(Value::Null);
                    if op == 1 && m["evt"] == "READY" {
                        s.pret = true;
                        envoyer(&mut s).await;
                    }
                    if op == 1 && m["evt"] == "ERROR" {
                        log(format!("discord : {}", m["data"]["message"].as_str().filter(|x| !x.is_empty()).unwrap_or("erreur")));
                    }
                    // Identifiant d'application inconnu, par exemple : Discord ferme.
                    if op == 2 {
                        let raison = m["message"].as_str().map(String::from).or_else(|| m["code"].as_i64().map(|c| c.to_string())).unwrap_or("?".into());
                        log(format!("discord : connexion refusee ({raison})"));
                    }
                }
            }
        }
    }
}

/* ----------------------------------------------------------- activites */

/// Texte limite a ce que Discord accepte (2 a 128 caracteres).
fn champ(t: &str) -> Option<String> {
    let u: Vec<u16> = t.trim().encode_utf16().take(128).collect();
    let t = String::from_utf16_lossy(&u);
    if t.encode_utf16().count() >= 2 {
        Some(t)
    } else if !t.is_empty() {
        Some(format!("{t} "))
    } else {
        None
    }
}

fn https_seul(u: &Value) -> Option<String> {
    u.as_str().filter(|u| u.starts_with("https://")).map(String::from)
}

fn boutons_propres(boutons: &[Value]) -> Vec<Value> {
    boutons
        .iter()
        .filter(|b| https_seul(&b["url"]).is_some())
        .take(2)
        .map(|b| {
            let label: Vec<u16> = match &b["label"] {
                Value::String(s) => s.clone(),
                Value::Null => "undefined".into(),
                v => v.to_string(),
            }
            .encode_utf16()
            .take(32)
            .collect();
            json!({ "label": String::from_utf16_lossy(&label), "url": b["url"] })
        })
        .collect()
}

struct Corps<'a> {
    details: &'a str,
    state: Option<&'a str>,
    since: Option<f64>,
    image: Option<String>,
    image_text: &'a str,
    buttons: &'a [Value],
}

/// Le nom affiche (« Joue a Everglades ») : Discord prend `name` a la place du
/// nom de l'application, verifie le 15/11/2026. `status_display_type` 0 = ce
/// nom dans la liste des membres. Un client Discord plus ancien l'ignore et
/// montre le nom de l'application.
fn base(nom: &str, c: Corps) -> Value {
    let mut a = Map::new();
    let mut mets = |k: &str, v: Option<Value>| {
        if let Some(v) = v {
            a.insert(k.into(), v);
        }
    };
    mets("name", champ(nom).map(Value::from));
    mets("status_display_type", Some(json!(0)));
    mets("details", champ(c.details).map(Value::from));
    mets("state", c.state.and_then(champ).map(Value::from));
    mets("timestamps", c.since.map(|s| json!({ "start": s.floor() })));
    mets("assets", c.image.map(|i| json!({ "large_image": i, "large_text": champ(c.image_text) })));
    let b = boutons_propres(c.buttons);
    if !b.is_empty() {
        mets("buttons", Some(Value::Array(b)));
    }
    mets("instance", Some(json!(false)));
    Value::Object(a)
}

/// Statut d'une partie : le nom du serveur, le HUB seulement en description.
/// `logo` doit etre une adresse https publique : Discord la telecharge
/// lui-meme (le HUB sert les logos sans jeton, par empreinte).
pub fn activity_for(instance: &Value, jouer: bool, since: f64, boutons: &[Value]) -> Value {
    let nom = instance["name"].as_str().unwrap_or("");
    let tagline = instance["tagline"].as_str().filter(|t| !t.is_empty()).unwrap_or("En jeu");
    base(nom, Corps { details: if jouer { tagline } else { "Lancement du jeu" }, state: Some("Via le Hub du RP"), since: Some(since), image: https_seul(&instance["logo"]), image_text: nom, buttons: boutons })
}

/// Statut du launcher ouvert, hors partie.
pub fn launcher_activity(since: f64, logo: &Value, boutons: &[Value]) -> Value {
    base("Hub du RP - Launcher", Corps { details: "Choisit son serveur", state: None, since: Some(since), image: https_seul(logo), image_text: "Hub du RP", buttons: boutons })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activites() {
        let i = json!({ "name": "Everglades", "tagline": "", "logo": "https://h/x.png" });
        let a = activity_for(&i, true, 1700000000123.0, &[json!({ "label": "Site", "url": "https://h" }), json!({ "label": "X", "url": "http://non" })]);
        assert_eq!(a["details"], "En jeu");
        assert_eq!(a["state"], "Via le Hub du RP");
        assert_eq!(a["timestamps"]["start"], 1700000000123.0);
        assert_eq!(a["buttons"], json!([{ "label": "Site", "url": "https://h" }]));
        assert_eq!(a["assets"]["large_image"], "https://h/x.png");
        assert_eq!(a["status_display_type"], 0);
        let l = launcher_activity(5.0, &json!("http://pas-https"), &[]);
        assert!(l.get("assets").is_none() && l.get("buttons").is_none());
        assert_eq!(l["name"], "Hub du RP - Launcher");
        // Un texte d'un seul caractere est complete, comme Discord l'exige.
        assert_eq!(champ("A").as_deref(), Some("A "));
        assert_eq!(champ("   "), None);
    }

    #[test]
    fn trames() {
        let t = trame(1, &json!({ "a": 1 }));
        assert_eq!(&t[..8], &[1, 0, 0, 0, 7, 0, 0, 0]);
        assert_eq!(&t[8..], br#"{"a":1}"#);
    }
}
