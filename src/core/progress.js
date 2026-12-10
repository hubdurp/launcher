'use strict';

/**
 * Suivi d'une installation, tel que le joueur le voit.
 *
 * L'installation emet des evenements bruts et irreguliers : cinq mille fichiers
 * de 2 Ko, puis une archive de 300 Mo en un seul bloc. Envoyes tels quels, ils
 * donnent une barre qui saute, puis qui reste figee pendant tout le gros
 * fichier. Ce suivi les ramene a un etat regulier, emis au plus huit fois par
 * seconde, et toujours emis tant que le travail dure : la barre avance au fil
 * des octets, le debit et le temps restant s'affichent, et une connexion qui
 * ne donne plus rien se voit au lieu de ressembler a un plantage.
 */

const TICK_MS = 125;
/** Fenetre du debit : assez longue pour lisser, assez courte pour suivre une chute. */
const SPEED_WINDOW_MS = 4000;
/** Sans un octet pendant ce delai, on previent le joueur (le telechargement, lui, reessaie seul). */
const STALL_MS = 8000;
/** Sous ce debit, tenu SLOW_MS sans interruption, l'interface signale une connexion lente. */
const SLOW_BPS = 64 * 1024;
const SLOW_MS = 20000;

function createTracker(emit, { now = Date.now, steps = [] } = {}) {
  let step = { key: null, label: '', index: 0 };
  let files = null; // { done, total }
  const recents = [];
  let unit = 'files'; // ce que mesure la barre : fichiers ou octets
  let active = new Set(); // fichiers en cours : { size, got }
  let samples = []; // [instant, octets recus]
  let lastByteAt = 0;
  let received = 0;
  let downloading = false;
  let since = 0; // debut de la periode de telechargement en cours
  let reconnects = 0;
  let dirty = true;
  let timer = null;
  let peak = 0; // la barre ne recule jamais dans une etape, meme si une nouvelle tentative repart de zero
  let span = [0, 1]; // part du segment que couvre l'operation en cours

  const index = (key) => Math.max(0, steps.findIndex((s) => s.key === key));

  function fraction() {
    if (!files || !files.total) return null;
    // Chaque fichier en cours compte pour la part deja recue : un mod de
    // 150 Mo fait avancer la barre au lieu de la laisser a 0 sur 1.
    let partial = 0;
    for (const f of active) if (f.size > 0) partial += Math.min(f.got / f.size, 1);
    return Math.min((files.done + partial) / files.total, 1);
  }

  function speed(t) {
    samples = samples.filter(([at]) => t - at <= SPEED_WINDOW_MS);
    if (samples.length < 2) return 0;
    const bytes = samples.reduce((n, [, b]) => n + b, 0);
    const span = Math.max(t - samples[0][0], 500);
    return bytes / (span / 1000);
  }

  function snapshot() {
    const t = now();
    const f = fraction();
    if (f !== null) peak = Math.max(peak, span[0] + f * (span[1] - span[0]));
    const bps = downloading ? speed(t) : 0;
    let remaining = null;
    if (unit === 'bytes' && bps > 0) {
      let left = 0;
      for (const a of active) left += Math.max(a.size - a.got, 0);
      if (left > 0) remaining = Math.ceil(left / bps);
    }
    return {
      key: step.key,
      label: step.label,
      index: step.index,
      count: steps.length,
      // null : rien a mesurer pour l'instant, l'interface anime la barre a la place.
      // Une operation suivante sans mesure garde ce que le segment a deja gagne.
      percent: f === null && peak === 0 ? null : Math.floor(peak * 1000) / 10,
      files: files ? { ...files } : null,
      speed: Math.round(bps),
      received,
      remaining,
      stalled: downloading && active.size > 0 && lastByteAt > 0 && t - lastByteAt > STALL_MS,
      slow: downloading && since > 0 && t - since > SLOW_MS && bps > 0 && bps < SLOW_BPS,
      reconnects,
      // Fichiers en cours et derniers termines, pour le tiroir des telechargements.
      current: [...active].filter((a) => a.name).slice(0, 8).map((a) => ({ name: a.name, got: a.got, size: a.size })),
      recent: recents.slice(),
    };
  }

  function tick() {
    // Meme sans nouvel evenement : le debit retombe, et une connexion figee doit finir par se dire.
    if (dirty || downloading) { dirty = false; emit(snapshot()); }
  }

  function start() {
    if (!timer) { timer = setInterval(tick, TICK_MS); timer.unref?.(); }
  }

  return {
    /**
     * Nouvelle operation. Plusieurs operations peuvent partager un segment
     * (Minecraft, ses bibliotheques, Fabric) : chacune dit quelle part elle en
     * couvre, et le segment continue d'avancer au lieu de repartir de zero.
     */
    step(key, label, part = [0, 1]) {
      // Meme segment : l'operation precedente est finie, on repart de sa borne, jamais en dessous.
      peak = key === step.key ? Math.max(peak, part[0]) : 0;
      span = part;
      step = { key, label, index: index(key) };
      files = null; unit = 'files'; active = new Set(); samples = []; received = 0;
      lastByteAt = 0; downloading = false; since = 0; reconnects = 0; dirty = true;
      start();
      emit(snapshot());
    },
    /** Change le libelle sans toucher a la mesure (« Verification », puis « Telechargement »). */
    label(label) { step = { ...step, label }; dirty = true; },
    /** Avancement en fichiers, tel que le donnent les telechargements groupes. */
    count(done, total) { files = { done, total }; dirty = true; },
    /** Un seul gros fichier : la barre suit ses octets. */
    single() { files = { done: 0, total: 1 }; unit = 'bytes'; dirty = true; },
    /**
     * Suivi d'un fichier, a passer a `download`. `begin(taille, deja)` au debut de
     * chaque tentative, `add(octets)` au fil de l'eau, `end()` une fois ecrit.
     */
    file() {
      const f = { size: 0, got: 0, name: '' };
      return {
        begin(size, already = 0, name = '') {
          // `already` : octets gardes d'une tentative precedente, hors debit.
          f.size = size || 0; f.got = already; f.name = name || f.name;
          if (!downloading) since = now();
          active.add(f); downloading = true; lastByteAt = now(); dirty = true;
        },
        /** La connexion de ce fichier vient d'etre remplacee pour lenteur. */
        slow() { reconnects++; dirty = true; },
        add(n) {
          f.got += n; received += n; lastByteAt = now(); samples.push([lastByteAt, n]); dirty = true;
        },
        end() {
          if (active.has(f) && f.name) { recents.push(f.name); if (recents.length > 8) recents.shift(); }
          active.delete(f);
          if (unit === 'bytes' && files) files.done = files.total;
          if (!active.size) downloading = false;
          dirty = true;
        },
      };
    },
    /** Arret du suivi ; un dernier etat part si quelque chose avait change. */
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
      if (dirty) emit(snapshot());
    },
    snapshot,
  };
}

module.exports = { createTracker, STALL_MS, SLOW_BPS, SLOW_MS };
