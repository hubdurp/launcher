'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createPublicKey, verify } = require('node:crypto');
const AdmZip = require('adm-zip');
const { download, fileHash } = require('./net');

/**
 * Mise a jour de l'interface sans republier le launcher.
 *
 * Le bundle est telecharge, verifie, puis charge DEPUIS LE DISQUE. Il ne
 * s'execute donc jamais depuis le reseau, mais il tourne avec le preload et a
 * acces aux commandes natives : c'est exactement pour cela que la signature
 * n'est pas optionnelle. Quelqu'un qui prend le controle du serveur de
 * distribution ne peut pas fabriquer un bundle accepte sans la cle privee,
 * qui ne quitte jamais la machine de build.
 *
 * Toute anomalie (reseau, hash, signature, version qui recule) retombe
 * silencieusement sur le dernier bundle valide, et a defaut sur celui embarque
 * dans l'application. Le joueur ne voit jamais d'ecran vide.
 */

const TIMEOUT_MS = 4000;

async function ensureUI(paths, cfg, log = () => {}) {
  const embedded = path.join(__dirname, '..', 'renderer', 'index.html');
  if (!cfg.ui?.baseUrl || !cfg.ui?.publicKey) return embedded;
  // Adresse d exemple restee dans la configuration : inutile de la chercher a
  // chaque ouverture, la fenetre attendait cet echec avant de s afficher.
  if (/(^|\.)example\.[a-z]+$/.test(new URL(cfg.ui.baseUrl).hostname)) return embedded;

  const uiRoot = path.join(paths.root, 'ui');
  const installed = await readInstalled(uiRoot);

  try {
    const latest = await fetchLatest(cfg.ui.baseUrl);

    // Un bundle plus ancien signe par le passe reste valide : sans ce garde-fou,
    // rejouer une ancienne version permettrait de reintroduire un bug corrige.
    if (installed && latest.build <= installed.build) {
      return indexOf(uiRoot, installed, embedded);
    }

    verifySignature(latest, cfg.ui.publicKey);

    const zipPath = path.join(uiRoot, `ui-${latest.build}.zip`);
    await download(new URL(latest.file, `${cfg.ui.baseUrl}/`).toString(), zipPath, { sha256: latest.sha256 });

    // Le hash a deja ete verifie au telechargement, mais le fichier a pu etre
    // remplace entre-temps : on relit avant d'extraire du code executable.
    if (await fileHash(zipPath, 'sha256') !== latest.sha256) throw new Error('hash du bundle invalide');

    const target = path.join(uiRoot, String(latest.build));
    await fsp.rm(target, { recursive: true, force: true });
    await extract(zipPath, target);
    await fsp.rm(zipPath, { force: true });

    if (!fs.existsSync(path.join(target, 'index.html'))) throw new Error('bundle sans index.html');

    await fsp.writeFile(path.join(uiRoot, 'current.json'), JSON.stringify(latest));
    await cleanOld(uiRoot, latest.build);
    log(`interface mise a jour (build ${latest.build})`);
    return path.join(target, 'index.html');
  } catch (err) {
    log(`interface distante ignoree : ${err.message}`);
    return indexOf(uiRoot, installed, embedded);
  }
}

function indexOf(uiRoot, installed, embedded) {
  if (!installed) return embedded;
  const local = path.join(uiRoot, String(installed.build), 'index.html');
  return fs.existsSync(local) ? local : embedded;
}

async function readInstalled(uiRoot) {
  try {
    return JSON.parse(await fsp.readFile(path.join(uiRoot, 'current.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function fetchLatest(baseUrl) {
  const res = await fetch(`${baseUrl}/ui-latest.json`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const latest = await res.json();
  for (const field of ['build', 'file', 'sha256', 'signature']) {
    if (latest[field] === undefined) throw new Error(`champ ${field} manquant`);
  }
  if (!Number.isInteger(latest.build)) throw new Error('build invalide');
  if (/[\\/]/.test(latest.file)) throw new Error('nom de fichier invalide');
  return latest;
}

/** La signature couvre le numero de build ET le hash : ni substitution, ni retour arriere. */
function verifySignature(latest, publicKeyPem) {
  const message = Buffer.from(`${latest.build}:${latest.sha256}`, 'utf8');
  const key = createPublicKey(publicKeyPem);
  if (!verify(null, message, key, Buffer.from(latest.signature, 'base64'))) {
    throw new Error('signature du bundle invalide');
  }
}

/** Extraction refusant toute entree qui sortirait du dossier cible. */
async function extract(zipPath, destDir) {
  const zip = new AdmZip(zipPath);
  const root = path.resolve(destDir);
  for (const entry of zip.getEntries()) {
    const target = path.resolve(root, entry.entryName);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error('entree hors du dossier cible');
    if (entry.isDirectory) { await fsp.mkdir(target, { recursive: true }); continue; }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, entry.getData());
  }
}

/** On garde le build precedent : de quoi revenir si le nouveau s'avere casse. */
async function cleanOld(uiRoot, keepBuild) {
  const entries = await fsp.readdir(uiRoot, { withFileTypes: true }).catch(() => []);
  const builds = entries.filter((e) => e.isDirectory() && /^\d+$/.test(e.name)).map((e) => Number(e.name));
  for (const build of builds.sort((a, b) => b - a).slice(2)) {
    await fsp.rm(path.join(uiRoot, String(build)), { recursive: true, force: true });
  }
  void keepBuild;
}

module.exports = { ensureUI, verifySignature };
