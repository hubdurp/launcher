'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { zipNames } = require('./mods');

/**
 * Packs de textures et shaders d'un serveur : `resourcepacks` et
 * `shaderpacks` du dossier de jeu. Le menage du modpack n'y touche jamais
 * (keepFolders), le joueur y range ce qu'il veut.
 *
 * Un pack est un .zip, ou un dossier deja decompresse. Ceux que le modpack
 * fournit sont montres comme tels et ne se retirent pas d'ici : ils
 * reviendraient a la prochaine verification.
 *
 * Le launcher n'active rien : Minecraft (Options, Packs de ressources) et Iris
 * (Options video, Shaders) choisissent eux-memes, une fois en jeu.
 */
const KINDS = {
  textures: { dir: 'resourcepacks', label: 'pack de textures' },
  shaders: { dir: 'shaderpacks', label: 'shader' },
};
const MAX_ZIP = 2 * 1024 * 1024 * 1024;

function kindOf(kind) {
  const k = KINDS[kind];
  if (!k) throw new Error('Type de pack inconnu');
  return k;
}

const packsDir = (gameDir, kind) => path.join(gameDir, kindOf(kind).dir);

/**
 * Est-ce un pack du bon type ? Un pack de textures a son `pack.mcmeta` a la
 * racine ; un shader, un dossier `shaders/`. Un zip mal fait (dossier en trop
 * a la racine) ne marcherait pas en jeu : autant le dire tout de suite.
 */
async function check(file, kind, st) {
  if (st.isDirectory()) {
    const probe = kind === 'textures' ? 'pack.mcmeta' : 'shaders';
    return fsp.access(path.join(file, probe)).then(() => null, () => 'dossier sans pack à l’intérieur');
  }
  if (!/\.zip$/i.test(file)) return 'ce n’est ni un .zip ni un dossier';
  const names = await zipNames(file).catch(() => null);
  if (!names) return 'archive illisible';
  const ok = kind === 'textures'
    ? names.includes('pack.mcmeta')
    : names.some((n) => n.startsWith('shaders/'));
  if (ok) return null;
  // Pack range dans un sous-dossier de l'archive : la cause la plus courante.
  const nested = kind === 'textures' ? names.some((n) => /^[^/]+\/pack\.mcmeta$/.test(n)) : names.some((n) => /^[^/]+\/shaders\//.test(n));
  return nested ? 'le pack est dans un sous-dossier de l’archive : Minecraft ne le lira pas' : `ce n’est pas un ${kindOf(kind).label}`;
}

/** Fichiers annexes qu'Iris range a cote des shaders (reglages en .txt) : pas des packs. */
const isPackEntry = (name) => !name.startsWith('.') && !/\.(txt|json|properties)$/i.test(name);

/**
 * Packs presents. `server` : chemins du manifeste du modpack (« resourcepacks/x.zip »).
 */
async function list(gameDir, kind, server = new Set()) {
  const dir = packsDir(gameDir, kind);
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const e of entries) {
    if (!isPackEntry(e.name)) continue;
    if (!e.isDirectory() && !/\.zip$/i.test(e.name)) continue;
    const st = await fsp.stat(path.join(dir, e.name)).catch(() => null);
    if (!st) continue;
    out.push({
      file: e.name,
      name: e.name.replace(/\.zip$/i, ''),
      folder: e.isDirectory(),
      size: e.isDirectory() ? null : st.size,
      server: server.has(`${kindOf(kind).dir}/${e.name}`),
      mtime: st.mtimeMs,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
}

function safeName(name) {
  const base = path.basename(String(name)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return base && !/^\.+$/.test(base) ? base : null;
}

/**
 * Copie des packs choisis. Un pack du meme nom est remplace, sauf s'il vient
 * du modpack. Rend { added: [nom], refused: [{ name, reason }] }.
 */
async function add(gameDir, kind, sources, server = new Set()) {
  const dir = packsDir(gameDir, kind);
  await fsp.mkdir(dir, { recursive: true });
  const added = [];
  const refused = [];
  for (const src of sources) {
    const label = path.basename(String(src));
    const name = safeName(label);
    const st = await fsp.stat(src).catch(() => null);
    if (!name || !st) { refused.push({ name: label, reason: 'introuvable' }); continue; }
    if (st.isFile() && st.size > MAX_ZIP) { refused.push({ name: label, reason: 'fichier trop lourd' }); continue; }
    const problem = await check(src, kind, st);
    if (problem) { refused.push({ name: label, reason: problem }); continue; }
    if (server.has(`${kindOf(kind).dir}/${name}`)) { refused.push({ name: label, reason: 'déjà fourni par le modpack' }); continue; }
    const target = path.join(dir, name);
    if (path.resolve(src) === path.resolve(target)) continue;
    await fsp.rm(target, { recursive: true, force: true });
    if (st.isDirectory()) await fsp.cp(src, target, { recursive: true });
    else await fsp.copyFile(src, target);
    added.push(name.replace(/\.zip$/i, ''));
  }
  return { added, refused };
}

/** Un pack de la liste, jamais un chemin venu d'ailleurs. */
async function packPath(gameDir, kind, file) {
  const found = (await list(gameDir, kind)).find((p) => p.file === file);
  if (!found) throw new Error('Pack introuvable');
  return path.join(packsDir(gameDir, kind), found.file);
}

/**
 * Installations qui ont des packs de ce type, la plus fournie d'abord.
 * `installs` : [{ key, label, dir }] (voir options.installations).
 */
async function sources(installs, kind) {
  const out = [];
  for (const i of installs) {
    const packs = await list(i.dir, kind);
    if (packs.length) out.push({ key: i.key, label: i.label, count: packs.length, dir: i.dir });
  }
  return out.sort((a, b) => b.count - a.count).slice(0, 12);
}

module.exports = { KINDS, packsDir, list, add, packPath, sources, check };
