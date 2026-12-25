//! Portage de `src/core/progress.js` : suivi d'une installation tel que le joueur le voit.
//!
//! L'installation produit des evenements bruts et irreguliers (cinq mille petits
//! fichiers, puis une archive de 300 Mo d'un bloc). Le suivi les ramene a un etat
//! regulier, emis au plus huit fois par seconde et tant que le travail dure : la
//! barre avance au fil des octets, et une connexion muette se voit.

use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TICK_MS: u64 = 125;
/// Fenetre du debit : assez longue pour lisser, assez courte pour suivre une chute.
const SPEED_WINDOW_MS: u128 = 4000;
/// Sans un octet pendant ce delai, on previent le joueur (le telechargement, lui, reessaie seul).
const STALL_MS: u128 = 8000;
/// Sous ce debit, tenu SLOW_MS sans interruption, l'interface signale une connexion lente.
const SLOW_BPS: f64 = 64.0 * 1024.0;
const SLOW_MS: u128 = 20000;

pub struct Etape {
    pub key: &'static str,
    pub label: &'static str,
}

#[derive(Default)]
struct Fichier {
    size: u64,
    got: u64,
    name: String,
}

struct Interne {
    steps: &'static [Etape],
    key: Option<String>,
    label: String,
    index: usize,
    files: Option<(u64, u64)>,
    recents: VecDeque<String>,
    octets: bool,
    /// Fichiers en cours, dans l'ordre ou ils ont commence.
    active: BTreeMap<u64, Fichier>,
    suivant: u64,
    samples: Vec<(Instant, u64)>,
    last_byte: Option<Instant>,
    received: u64,
    downloading: bool,
    since: Option<Instant>,
    reconnects: u64,
    dirty: bool,
    /// La barre ne recule jamais dans une etape, meme si un essai repart de zero.
    peak: f64,
    span: (f64, f64),
}

type Emettre = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Clone)]
pub struct Suivi {
    i: Arc<Mutex<Interne>>,
    emit: Emettre,
    minuterie: Arc<Mutex<Option<tauri::async_runtime::JoinHandle<()>>>>,
}

impl Interne {
    fn fraction(&self) -> Option<f64> {
        let (done, total) = self.files?;
        if total == 0 {
            return None;
        }
        // Chaque fichier en cours compte pour la part deja recue : un mod de
        // 150 Mo fait avancer la barre au lieu de la laisser a 0 sur 1.
        let partiel: f64 = self.active.values().filter(|f| f.size > 0).map(|f| (f.got as f64 / f.size as f64).min(1.0)).sum();
        Some(((done as f64 + partiel) / total as f64).min(1.0))
    }

    fn speed(&mut self, t: Instant) -> f64 {
        self.samples.retain(|(at, _)| t.duration_since(*at).as_millis() <= SPEED_WINDOW_MS);
        if self.samples.len() < 2 {
            return 0.0;
        }
        let bytes: u64 = self.samples.iter().map(|(_, b)| b).sum();
        let span = (t.duration_since(self.samples[0].0).as_millis() as f64).max(500.0);
        bytes as f64 / (span / 1000.0)
    }

    fn snapshot(&mut self) -> Value {
        let t = Instant::now();
        let f = self.fraction();
        if let Some(f) = f {
            self.peak = self.peak.max(self.span.0 + f * (self.span.1 - self.span.0));
        }
        let bps = if self.downloading { self.speed(t) } else { 0.0 };
        let mut remaining = Value::Null;
        if self.octets && bps > 0.0 {
            let left: u64 = self.active.values().map(|a| a.size.saturating_sub(a.got)).sum();
            if left > 0 {
                remaining = json!((left as f64 / bps).ceil() as u64);
            }
        }
        let percent = if f.is_none() && self.peak == 0.0 { Value::Null } else { json!((self.peak * 1000.0).floor() / 10.0) };
        json!({
            "key": self.key,
            "label": self.label,
            "index": self.index,
            "count": self.steps.len(),
            // null : rien a mesurer pour l'instant, l'interface anime la barre a la place.
            "percent": percent,
            "files": self.files.map(|(d, t)| json!({ "done": d, "total": t })),
            "speed": bps.round() as u64,
            "received": self.received,
            "remaining": remaining,
            "stalled": self.downloading && !self.active.is_empty() && self.last_byte.is_some_and(|l| t.duration_since(l).as_millis() > STALL_MS),
            "slow": self.downloading && self.since.is_some_and(|s| t.duration_since(s).as_millis() > SLOW_MS) && bps > 0.0 && bps < SLOW_BPS,
            "reconnects": self.reconnects,
            // Fichiers en cours et derniers termines, pour le tiroir des telechargements.
            "current": self.active.values().filter(|a| !a.name.is_empty()).take(8).map(|a| json!({ "name": a.name, "got": a.got, "size": a.size })).collect::<Vec<_>>(),
            "recent": self.recents.iter().collect::<Vec<_>>(),
        })
    }
}

impl Suivi {
    pub fn new(steps: &'static [Etape], emit: impl Fn(Value) + Send + Sync + 'static) -> Suivi {
        Suivi {
            i: Arc::new(Mutex::new(Interne {
                steps,
                key: None,
                label: String::new(),
                index: 0,
                files: None,
                recents: VecDeque::new(),
                octets: false,
                active: BTreeMap::new(),
                suivant: 0,
                samples: vec![],
                last_byte: None,
                received: 0,
                downloading: false,
                since: None,
                reconnects: 0,
                dirty: true,
                peak: 0.0,
                span: (0.0, 1.0),
            })),
            emit: Arc::new(emit),
            minuterie: Arc::new(Mutex::new(None)),
        }
    }

    fn demarrer(&self) {
        let mut m = self.minuterie.lock().unwrap();
        if m.is_some() {
            return;
        }
        let i = self.i.clone();
        let emit = self.emit.clone();
        *m = Some(tauri::async_runtime::spawn(async move {
            let mut tic = tokio::time::interval(Duration::from_millis(TICK_MS));
            loop {
                tic.tick().await;
                // Meme sans nouvel evenement : le debit retombe, et une connexion figee doit finir par se dire.
                let s = {
                    let mut g = i.lock().unwrap();
                    if g.dirty || g.downloading {
                        g.dirty = false;
                        Some(g.snapshot())
                    } else {
                        None
                    }
                };
                if let Some(s) = s {
                    emit(s);
                }
            }
        }));
    }

    /// Nouvelle operation. Plusieurs operations peuvent partager un segment
    /// (Minecraft, ses bibliotheques, Fabric) : chacune dit quelle part elle en couvre.
    pub fn step(&self, key: &str, label: &str, part: (f64, f64)) {
        let s = {
            let mut g = self.i.lock().unwrap();
            g.peak = if g.key.as_deref() == Some(key) { g.peak.max(part.0) } else { 0.0 };
            g.span = part;
            g.index = g.steps.iter().position(|s| s.key == key).unwrap_or(0);
            g.key = Some(key.into());
            g.label = label.into();
            g.files = None;
            g.octets = false;
            g.active.clear();
            g.samples.clear();
            g.received = 0;
            g.last_byte = None;
            g.downloading = false;
            g.since = None;
            g.reconnects = 0;
            g.dirty = true;
            g.snapshot()
        };
        self.demarrer();
        (self.emit)(s);
    }

    pub fn label(&self, label: &str) {
        let mut g = self.i.lock().unwrap();
        g.label = label.into();
        g.dirty = true;
    }

    /// Avancement en fichiers, tel que le donnent les telechargements groupes.
    pub fn count(&self, done: usize, total: usize) {
        let mut g = self.i.lock().unwrap();
        g.files = Some((done as u64, total as u64));
        g.dirty = true;
    }

    /// Un seul gros fichier : la barre suit ses octets.
    pub fn single(&self) {
        let mut g = self.i.lock().unwrap();
        g.files = Some((0, 1));
        g.octets = true;
        g.dirty = true;
    }

    pub fn file(&self) -> FichierSuivi {
        let mut g = self.i.lock().unwrap();
        g.suivant += 1;
        FichierSuivi { i: self.i.clone(), id: g.suivant }
    }

    /// Arret du suivi ; un dernier etat part si quelque chose avait change.
    pub fn stop(&self) {
        if let Some(m) = self.minuterie.lock().unwrap().take() {
            m.abort();
        }
        let s = {
            let mut g = self.i.lock().unwrap();
            if g.dirty {
                g.dirty = false;
                Some(g.snapshot())
            } else {
                None
            }
        };
        if let Some(s) = s {
            (self.emit)(s);
        }
    }
}

impl Drop for Suivi {
    fn drop(&mut self) {
        // Derniere copie relachee : la minuterie ne doit pas survivre au suivi.
        if Arc::strong_count(&self.minuterie) == 1 {
            if let Some(m) = self.minuterie.lock().unwrap().take() {
                m.abort();
            }
        }
    }
}

/// Suivi d'un fichier, passe a `download` : `begin` a chaque tentative, `add` au fil de l'eau, `end` une fois ecrit.
#[derive(Clone)]
pub struct FichierSuivi {
    i: Arc<Mutex<Interne>>,
    id: u64,
}

impl FichierSuivi {
    pub fn begin(&self, size: u64, deja: u64, name: String) {
        let mut g = self.i.lock().unwrap();
        let now = Instant::now();
        if !g.downloading {
            g.since = Some(now);
        }
        let f = g.active.entry(self.id).or_default();
        f.size = size;
        // `deja` : octets gardes d'une tentative precedente, hors debit.
        f.got = deja;
        if !name.is_empty() {
            f.name = name;
        }
        g.downloading = true;
        g.last_byte = Some(now);
        g.dirty = true;
    }

    /// La connexion de ce fichier vient d'etre remplacee pour lenteur.
    pub fn slow(&self) {
        let mut g = self.i.lock().unwrap();
        g.reconnects += 1;
        g.dirty = true;
    }

    pub fn add(&self, n: u64) {
        let mut g = self.i.lock().unwrap();
        let now = Instant::now();
        if let Some(f) = g.active.get_mut(&self.id) {
            f.got += n;
        }
        g.received += n;
        g.last_byte = Some(now);
        g.samples.push((now, n));
        g.dirty = true;
    }

    pub fn end(&self) {
        let mut g = self.i.lock().unwrap();
        if let Some(f) = g.active.remove(&self.id) {
            if !f.name.is_empty() {
                g.recents.push_back(f.name);
                if g.recents.len() > 8 {
                    g.recents.pop_front();
                }
            }
        }
        if g.octets {
            if let Some((_, t)) = g.files {
                g.files = Some((t, t));
            }
        }
        if g.active.is_empty() {
            g.downloading = false;
        }
        g.dirty = true;
    }
}
