'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { fileHash, exists, download, runAll } = require('./net');

/**
 * Couche "contenu du serveur" : mods, configs, resourcepacks, shaders.
 * Servie par le hub, derriere le jeton du joueur :
 *   <base>/manifest         { build, files: { "mods/xxx.jar": "<sha256>", ... }, mods }
 *   <base>/archive          l'arborescence complete, en zip
 *   <base>/objects/<sha256> chaque fichier, par son empreinte
 *
 * Par empreinte plutot que par chemin : un fichier deplace ou partage entre
 * deux instances reste le meme objet, et le hub ne sert que ce qui appartient
 * a la publication en ligne.
 */
async function fetchManifest(baseUrl, dest, { headers } = {}) {
  const res = await fetch(`${baseUrl}/manifest`, { cache: 'no-store', headers });
  if (res.status === 401) throw new Error('Session du HUB expirée : reconnectez votre compte Discord');
  // Le hub repond « introuvable » a qui n'a pas acces, pour ne rien devoiler.
  if (res.status === 404) throw new Error("Instance inaccessible : votre accès a peut-être été retiré");
  if (!res.ok) throw new Error(`Manifeste du pack indisponible (HTTP ${res.status})`);
  const json = await res.json();
  // Un manifeste qui designe un chemin hors du dossier du jeu, ou une empreinte
  // malformee, est refuse en bloc : ecrire « ../../Startup/x.cmd » serait executer
  // du code chez le joueur sans meme lancer le jeu.
  const files = json.files && typeof json.files === 'object' ? json.files : {};
  for (const [rel, sha] of Object.entries(files)) {
    if (!cheminSur(rel)) throw new Error(`Manifeste refusé : chemin invalide (${String(rel).slice(0, 80)})`);
    if (!/^[0-9a-f]{64}$/.test(String(sha))) throw new Error('Manifeste refusé : empreinte invalide');
  }
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.writeFile(dest, JSON.stringify(json));
  // `mods` : mods optionnels et mods personnels permis (voir core/mods.js).
  return {
    build: Number.isInteger(json.build) ? json.build : null,
    files: json.files || {},
    mods: json.mods || { allowCustom: false, optional: [] },
    // Sans ce champ recopie ici, le lancement durci de la vigie ne s'activait jamais.
    vigie: json.vigie === true,
    seed: lireGraines(json.seed),
  };
}

/**
 * Chemin relatif sur : separateurs « / », pas de segment vide, « . » ou « .. »,
 * pas de lecteur ni de racine, pas de caracteres que Windows interprete
 * (« : » des flux alternatifs, « < > | ? * " »), pas de nom reserve (CON, NUL...).
 */
function cheminSur(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 400) return false;
  if (rel.includes('\\') || rel.startsWith('/')) return false;
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) return false;
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(seg)) return false;
    if (/[. ]$/.test(seg)) return false;
  }
  return true;
}

/** Garde-fou au moment d'ecrire : le chemin final reste sous le dossier du jeu. */
function sousDossier(base, rel) {
  const cible = path.resolve(base, rel);
  const racine = path.resolve(base) + path.sep;
  if (!cible.startsWith(racine)) throw new Error(`Chemin hors du dossier du jeu : ${String(rel).slice(0, 80)}`);
  return cible;
}

/**
 * Fichiers graines : chemins relatifs (un dossier finit par /), sans remontee.
 * Le HUB filtre deja ; on refiltre, ces chemins decident de ce qu'on n'ecrase pas.
 */
function lireGraines(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l) => String(l).trim().replace(/\\/g, '/'))
    .filter((l) => l && l.length <= 200 && !l.startsWith('/') && !/^[a-z]:/i.test(l) && !/(^|\/)\.\.(\/|$)/.test(l))
    .slice(0, 60);
}

/** Vrai si `rel` est une graine : chemin exact, ou sous un dossier graine. */
function estGraine(rel, graines) {
  return graines.some((g) => (g.endsWith('/') ? rel.startsWith(g) : rel === g));
}

/**
 * Au-dela du seuil, recopier l'archive complete coute moins cher que N requetes.
 * C'est le cas d'une premiere installation ou d'un changement de version majeur.
 */
function shouldUseArchive(staleCount, total, threshold) {
  return total > 0 && staleCount / total > threshold;
}

async function downloadFiles(baseUrl, gameDir, stale, manifest, { concurrency, onProgress, file, headers, staging }) {
  const tasks = stale.map((rel) => async () => {
    const dest = sousDossier(gameDir, rel);
    // Fichier deja recu pendant la partie precedente : il suffit de le poser.
    // `download` le revérifie par son empreinte avant de s'en contenter.
    if (staging) {
      const pret = path.join(staging, manifest[rel]);
      if (await exists(pret)) {
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.copyFile(pret, dest).catch(() => {});
      }
    }
    return download(`${baseUrl}/objects/${manifest[rel]}`, dest, { sha256: manifest[rel], track: file?.(), headers });
  });
  await runAll(tasks, concurrency, (done, total) => onProgress?.({ phase: 'pack', done, total }));
}

async function downloadArchive(baseUrl, gameDir, archivePath, { file, headers, onExtract, only } = {}) {
  await download(`${baseUrl}/archive`, archivePath, { track: file?.(), headers });
  await extractZip(archivePath, gameDir, onExtract, only);
  await fsp.rm(archivePath, { force: true });
}

/**
 * Relecture de ce que l'archive vient de poser. L'archive n'a pas d'empreinte a
 * elle : sans cette passe, un fichier corrompu ou substitue dans le zip etait
 * enregistre comme verifie et n'etait plus jamais recontrole.
 * Rend les fichiers conformes avec ce qui a ete mesure, et ceux a retelecharger.
 */
async function verifyExtracted(gameDir, rels, manifest, { concurrency = 8, onProgress } = {}) {
  const ok = {};
  const bad = [];
  await runAll(rels.map((rel) => async () => {
    const file = sousDossier(gameDir, rel);
    try {
      const st = await fsp.stat(file);
      const hash = await fileHash(file, 'sha256');
      if (hash === manifest[rel]) ok[rel] = { size: st.size, mtime: st.mtimeMs, hash };
      else bad.push(rel);
    } catch {
      bad.push(rel);
    }
  }), concurrency, (done, total) => onProgress?.({ phase: 'verify', done, total }));
  return { ok, bad };
}

/** Poids de l'archive complete, lu dans l'en-tete de la reponse sans rien telecharger. */
async function archiveSize(baseUrl, { headers } = {}) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 8000);
  try {
    const res = await fetch(`${baseUrl}/archive`, { headers, signal: stop.signal });
    return res.ok ? Number(res.headers.get('content-length')) || 0 : 0;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/**
 * Extraction sans dependance. Refuse toute entree qui sortirait du game dir :
 * une archive servie par un tiers ne doit pas pouvoir ecrire dans System32.
 */
async function extractZip(zipPath, destDir, onExtract, only = null) {
  const AdmZip = tryRequire('adm-zip');
  if (AdmZip) {
    const zip = new AdmZip(zipPath);
    const entries = zip.getEntries();
    let done = 0;
    for (const entry of entries) {
      onExtract?.(++done, entries.length);
      const target = path.resolve(destDir, entry.entryName);
      if (!target.startsWith(path.resolve(destDir) + path.sep)) continue;
      if (entry.isDirectory) { if (!only) await fsp.mkdir(target, { recursive: true }); continue; }
      // Seuls les chemins du manifeste sortent de l'archive : un fichier en trop
      // (options.txt, script, mod non publie) n'a aucune empreinte qui le garantisse.
      if (only && !only.has(entry.entryName.replace(/\\/g, '/'))) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      // Decompression hors du fil principal : en synchrone, un gros modpack
      // figeait toute la fenetre (« ne repond pas ») pendant l'extraction.
      const data = await new Promise((resolve, reject) => {
        entry.getDataAsync((buf, err) => (err ? reject(new Error(String(err))) : resolve(buf)));
      });
      await fsp.writeFile(target, data);
    }
    return;
  }
  throw new Error("adm-zip est requis pour extraire l'archive du pack");
}

function tryRequire(name) {
  try { return require(name); } catch { return null; }
}

/**
 * Supprime ce qui n'est pas au manifeste dans les dossiers stricts (mods),
 * en epargnant les dossiers du joueur. Cote client c'est du confort, pas de
 * l'anti-triche : la verification qui compte se fait sur le serveur.
 */
async function cleanup(manifest, gameDir, { keepFolders, strictFolders, allowedHashes = [] }) {
  const known = new Set(Object.keys(manifest).map((r) => path.join(gameDir, r)));
  const allowed = new Set(allowedHashes);
  const removed = [];

  for (const folder of strictFolders) {
    if (!cheminSur(String(folder))) continue;
    const dir = sousDossier(gameDir, folder);
    if (!(await exists(dir))) continue;
    for (const file of await walk(dir)) {
      if (known.has(file)) continue;
      const rel = path.relative(gameDir, file).split(path.sep).join('/');
      if (keepFolders.some((k) => rel.startsWith(`${k}/`))) continue;
      if (allowed.size && allowed.has(await fileHash(file, 'sha256'))) continue;
      await fsp.rm(file, { force: true });
      removed.push(rel);
    }
  }
  return removed;
}

async function walk(dir) {
  const out = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p));
    else out.push(p);
  }
  return out;
}

module.exports = { fetchManifest, shouldUseArchive, downloadFiles, downloadArchive, verifyExtracted, archiveSize, cleanup, estGraine, cheminSur, sousDossier };
