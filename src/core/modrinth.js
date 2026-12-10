'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { fileHash, download } = require('./net');

/**
 * Mises a jour des mods personnels, par Modrinth.
 *
 * Modrinth reconnait un fichier a son empreinte : on lui envoie le sha1 de
 * chaque mod du joueur, il rend la derniere version compatible (Fabric, meme
 * version de Minecraft) du meme projet. Un fichier qu'il ne connait pas
 * (mod pris ailleurs, compile a la main) n'a simplement pas de mise a jour.
 *
 * L'API demande un User-Agent qui nomme l'application : rien de personnel.
 */
const API = 'https://api.modrinth.com/v2';
const TIMEOUT_MS = 10000;

let userAgent = 'HubDuRP-Launcher (hubdurp.fr)';
function setVersion(version) {
  userAgent = `HubDuRP-Launcher/${version} (hubdurp.fr)`;
}

/** Les telechargements ne viennent que du CDN de Modrinth. */
const fromCdn = (url) => {
  try { return new URL(url).hostname === 'cdn.modrinth.com'; } catch { return false; }
};

/**
 * `files` : [{ file, path }]. Rend { <file>: { version, name, url, filename, sha1, size } }
 * pour ceux qui ont une version plus recente.
 */
async function checkUpdates(files, { minecraft, loader = 'fabric' }) {
  const hashes = new Map();
  for (const f of files) {
    const sha1 = await fileHash(f.path, 'sha1').catch(() => null);
    if (sha1) hashes.set(sha1, f.file);
  }
  if (!hashes.size) return {};

  const res = await fetch(`${API}/version_files/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
    body: JSON.stringify({ hashes: [...hashes.keys()], algorithm: 'sha1', loaders: [loader], game_versions: [minecraft] }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Modrinth ne répond pas (HTTP ${res.status})`);
  const found = await res.json();

  const out = {};
  for (const [sha1, version] of Object.entries(found || {})) {
    const file = hashes.get(sha1);
    const primary = (version?.files || []).find((f) => f.primary) || version?.files?.[0];
    if (!file || !primary?.hashes?.sha1 || !fromCdn(primary.url)) continue;
    if (primary.hashes.sha1 === sha1) continue; // deja la derniere
    if (!/\.jar$/i.test(primary.filename || '')) continue;
    out[file] = {
      version: String(version.version_number || '').slice(0, 64),
      name: String(version.name || '').slice(0, 120),
      url: primary.url,
      filename: path.basename(primary.filename),
      sha1: primary.hashes.sha1,
      size: Number(primary.size) || 0,
    };
  }
  return out;
}

/** Telecharge la nouvelle version dans `tmpDir`, verifiee par son empreinte. Rend son chemin. */
async function fetchUpdate(update, tmpDir) {
  if (!fromCdn(update.url)) throw new Error('Adresse de téléchargement refusée');
  await fsp.mkdir(tmpDir, { recursive: true });
  const dest = path.join(tmpDir, update.filename);
  await download(update.url, dest, { sha1: update.sha1, headers: { 'User-Agent': userAgent } });
  return dest;
}

module.exports = { setVersion, checkUpdates, fetchUpdate };
