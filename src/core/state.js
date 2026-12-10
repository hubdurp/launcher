'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fileHash, runAll } = require('./net');

/**
 * Etat local de l'instance : ce qu'on croit savoir des fichiers deja verifies.
 *
 * Mesure sur un pack reel de 59 387 fichiers (462 Mo) :
 *   hash sha256 de tout, en parallele ... 31 s
 *   stat de tout, sans rien hasher ...... 20 s
 *
 * Autrement dit le cout est dans les appels systeme, pas dans le calcul. Un
 * cache qui evite de rehasher fait donc gagner 11 s sur 31, et seul le fait de
 * ne pas parcourir les fichiers du tout fait gagner les 20 autres. D'ou les
 * deux niveaux ci-dessous.
 */
const STATE_FILE = '.launcher-state.json';

async function load(gameDir) {
  try {
    return JSON.parse(await fsp.readFile(path.join(gameDir, STATE_FILE), 'utf8'));
  } catch {
    return { manifestHash: null, files: {} };
  }
}

async function save(gameDir, state) {
  await fsp.writeFile(path.join(gameDir, STATE_FILE), JSON.stringify(state));
}

/** Empreinte du manifeste, pour savoir en une comparaison si le pack a bouge. */
const manifestHash = (manifest) =>
  createHash('sha256').update(JSON.stringify(manifest)).digest('hex');

/**
 * Entrees a retelecharger.
 *
 * Trois niveaux, du moins cher au plus cher :
 *   - manifeste inchange depuis la derniere verification complete : rien a faire ;
 *   - fichier dont mtime et taille n'ont pas bouge depuis son dernier hash :
 *     on fait confiance au cache ;
 *   - sinon seulement, on hashe.
 *
 * `full` force la verification integrale, pour un bouton "Reparer".
 */
async function diff(manifest, gameDir, { state, concurrency = 16, full = false, onProgress } = {}) {
  const current = manifestHash(manifest);

  if (!full && state.manifestHash === current) {
    // Le pack n'a pas change et on l'avait verifie entierement : on se contente
    // de verifier que rien n'a disparu, ce qui n'ouvre aucun fichier.
    const missing = [];
    await runAll(
      Object.keys(manifest).map((rel) => async () => {
        try { await fsp.stat(path.join(gameDir, rel)); } catch { missing.push(rel); }
      }),
      concurrency,
    );
    return { stale: missing, state, verified: false };
  }

  const stale = [];
  const files = {};
  const entries = Object.entries(manifest);

  await runAll(entries.map(([rel, hash]) => async () => {
    const file = path.join(gameDir, rel);
    let st;
    try { st = await fsp.stat(file); } catch { stale.push(rel); return; }

    const cached = state.files[rel];
    if (!full && cached && cached.size === st.size && cached.mtime === st.mtimeMs && cached.hash === hash) {
      files[rel] = cached;
      return;
    }

    const actual = await fileHash(file, 'sha256');
    if (actual !== hash) { stale.push(rel); return; }
    files[rel] = { size: st.size, mtime: st.mtimeMs, hash: actual };
  }), concurrency, (done, total) => onProgress?.({ phase: 'verify', done, total }));

  return { stale, state: { manifestHash: current, files }, verified: true };
}

/** Apres telechargement, enregistre les fichiers recus sans les relire. */
async function record(state, gameDir, relPaths, manifest) {
  for (const rel of relPaths) {
    try {
      const st = await fsp.stat(path.join(gameDir, rel));
      state.files[rel] = { size: st.size, mtime: st.mtimeMs, hash: manifest[rel] };
    } catch { /* le fichier a disparu entre-temps, il sera revu au prochain tour */ }
  }
  return state;
}

module.exports = { load, save, diff, record, manifestHash, STATE_FILE };
