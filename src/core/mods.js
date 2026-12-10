'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const zlib = require('node:zlib');
const { fileHash } = require('./net');

/**
 * Mods optionnels du serveur et mods personnels du joueur.
 *
 * Optionnels : le HUB les liste avec le manifeste (`mods.optional`, chacun
 * avec son reglage par defaut). Le joueur coche ou decoche ; un mod decoche
 * est simplement retire du manifeste avant l'installation, si bien que la
 * synchronisation ne le telecharge pas et que le menage du dossier mods
 * l'enleve s'il y etait.
 *
 * Personnels : rangés dans `mods-perso`, a cote de `mods` et jamais dedans,
 * pour que le menage du modpack n'y touche pas. Fabric les charge par
 * `fabric.addMods`, fichier par fichier, ce qui permet d'ecarter un mod que
 * le modpack fournit deja (deux fois le meme mod, et le jeu refuse de demarrer).
 * Un mod personnel desactive porte l'extension `.jar.disabled`, comme le font
 * les autres launchers : Fabric l'ignore et le joueur le retrouve tel quel.
 *
 * Liste blanche : quand le serveur la tient (`mods.allowed` du manifeste), un
 * mod personnel n'est charge que si son SHA-256 y figure. Un identifiant de
 * mod se recopie dans n'importe quel jar, une empreinte non. Ce filtre evite
 * au joueur honnete d'etre refuse par le serveur ; la decision qui compte est
 * prise par le serveur (vigie), qui recoit les memes empreintes.
 */

const PERSO = 'mods-perso';
const CHOICES = 'mods-choix.json';
const DISABLED = '.disabled';
const MAX_JAR = 512 * 1024 * 1024;

const persoDir = (instanceDir) => path.join(instanceDir, PERSO);

/* ------------------------------------------------------- fiche d'un jar */

async function readAt(fh, pos, len) {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
}

/** Une entree du zip, sans lire le reste : seul le repertoire central est parcouru. */
async function zipEntry(file, wanted) {
  const fh = await fsp.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const tailLen = Math.min(size, 65557);
    const tail = await readAt(fh, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    const count = tail.readUInt16LE(eocd + 10);
    const dirSize = tail.readUInt32LE(eocd + 12);
    const dirOffset = tail.readUInt32LE(eocd + 16);
    if (dirSize > 32 * 1024 * 1024) return null;
    const dir = await readAt(fh, dirOffset, dirSize);
    let p = 0;
    for (let n = 0; n < count && p + 46 <= dir.length; n++) {
      if (dir.readUInt32LE(p) !== 0x02014b50) return null;
      const method = dir.readUInt16LE(p + 10);
      const compressed = dir.readUInt32LE(p + 20);
      const nameLen = dir.readUInt16LE(p + 28);
      const extraLen = dir.readUInt16LE(p + 30);
      const commentLen = dir.readUInt16LE(p + 32);
      const local = dir.readUInt32LE(p + 42);
      const name = dir.subarray(p + 46, p + 46 + nameLen).toString('utf8');
      p += 46 + nameLen + extraLen + commentLen;
      if (name !== wanted) continue;
      if (compressed > 4 * 1024 * 1024) return null;
      const head = await readAt(fh, local, 30);
      if (head.length < 30 || head.readUInt32LE(0) !== 0x04034b50) return null;
      const data = await readAt(fh, local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), compressed);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: 4 * 1024 * 1024 });
      return null;
    }
    return null;
  } finally {
    await fh.close();
  }
}

/** Noms des entrees du zip (repertoire central seul), ou null si ce n'est pas un zip lisible. */
async function zipNames(file, max = 20000) {
  const fh = await fsp.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const tailLen = Math.min(size, 65557);
    const tail = await readAt(fh, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    const count = Math.min(tail.readUInt16LE(eocd + 10), max);
    const dirSize = tail.readUInt32LE(eocd + 12);
    if (dirSize > 32 * 1024 * 1024) return null;
    const dir = await readAt(fh, tail.readUInt32LE(eocd + 16), dirSize);
    const names = [];
    let p = 0;
    for (let n = 0; n < count && p + 46 <= dir.length; n++) {
      if (dir.readUInt32LE(p) !== 0x02014b50) return null;
      const nameLen = dir.readUInt16LE(p + 28);
      names.push(dir.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
      p += 46 + nameLen + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
    }
    return names;
  } finally {
    await fh.close();
  }
}

const infoCache = new Map();

/** Fiche Fabric du jar ({ id, name, version, description, provides }), ou null. */
async function jarInfo(file) {
  const st = await fsp.stat(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (infoCache.has(key)) return infoCache.get(key);
  let info = null;
  let raw;
  try {
    raw = await zipEntry(file, 'fabric.mod.json');
  } catch {
    // Illisible pour l'instant (verrouille, en cours de copie) : rien de memorise, on relira.
    return null;
  }
  try {
    if (raw) {
      // Certains mods laissent des retours a la ligne bruts dans leurs chaines.
      const json = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '').replace(/[\r\n\t]+/g, ' '));
      if (typeof json.id === 'string' && json.id) {
        info = {
          id: json.id,
          name: typeof json.name === 'string' && json.name.trim() ? json.name.trim() : json.id,
          version: typeof json.version === 'string' ? json.version : null,
          description: typeof json.description === 'string' ? json.description.trim().slice(0, 300) : '',
          provides: Array.isArray(json.provides) ? json.provides.filter((p) => typeof p === 'string') : [],
        };
      }
    }
  } catch {
    info = null;
  }
  infoCache.set(key, info);
  return info;
}

/* ---------------------------------------------------- mods optionnels */

async function loadChoices(instanceDir) {
  const raw = await fsp.readFile(path.join(instanceDir, CHOICES), 'utf8').then(JSON.parse, () => null);
  return { optional: raw && typeof raw.optional === 'object' && raw.optional ? raw.optional : {} };
}

async function saveChoice(instanceDir, key, enabled) {
  const choices = await loadChoices(instanceDir);
  choices.optional[String(key)] = enabled === true;
  await fsp.mkdir(instanceDir, { recursive: true });
  await fsp.writeFile(path.join(instanceDir, CHOICES), JSON.stringify(choices, null, 2));
  return choices;
}

/** Un mod optionnel est actif s'il a ete coche, ou si le joueur n'a rien choisi et qu'il l'est par defaut. */
const isOn = (mod, choices) => (typeof choices.optional[mod.key] === 'boolean' ? choices.optional[mod.key] : mod.default !== false);

/** Le manifeste moins les mods optionnels que le joueur a desactives. */
function applyChoices(files, mods, choices) {
  const out = { ...files };
  for (const m of mods?.optional || []) {
    if (typeof m?.path === 'string' && !isOn(m, choices)) delete out[m.path];
  }
  return out;
}

/* ---------------------------------------------------- mods personnels */

const SHA256 = /^[0-9a-f]{64}$/;
const SHA1 = /^[0-9a-f]{40}$/;

/**
 * Ce que le serveur permet, d'apres le bloc `mods` du manifeste :
 * { allow, restricted, sha256, sha1, list }. Sans `allowed` (HUB plus ancien,
 * ou serveur qui accepte tout), rien n'est filtre.
 */
function customPolicy(m) {
  if (!m || m.allowCustom !== true) return { allow: false, restricted: false };
  if (m.customFree === true || !Array.isArray(m.allowed)) return { allow: true, restricted: false };
  const sha256 = new Set();
  const sha1 = new Set();
  const list = [];
  for (const a of m.allowed) {
    const h = typeof a?.sha256 === 'string' ? a.sha256.toLowerCase() : '';
    if (!SHA256.test(h)) continue;
    sha256.add(h);
    if (typeof a.sha1 === 'string' && SHA1.test(a.sha1.toLowerCase())) sha1.add(a.sha1.toLowerCase());
    list.push({
      name: typeof a.name === 'string' ? a.name.slice(0, 120) : h.slice(0, 12),
      version: typeof a.version === 'string' ? a.version.slice(0, 64) : null,
    });
  }
  list.sort((x, y) => x.name.localeCompare(y.name, 'fr', { sensitivity: 'base' }) || String(x.version).localeCompare(String(y.version)));
  return { allow: true, restricted: true, sha256, sha1, list };
}

const listed = (policy, sha) => !policy?.restricted || (!!sha && policy.sha256.has(sha));

/** SHA-256 d'un fichier, garde tant que sa taille et sa date ne bougent pas. */
const hashCache = new Map();
async function sha256Of(file, st) {
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (hashCache.has(key)) return hashCache.get(key);
  const h = await fileHash(file, 'sha256').catch(() => null);
  if (h) hashCache.set(key, h);
  return h;
}

const isJar = (name) => /\.jar$/i.test(name);
const isDisabledJar = (name) => /\.jar\.disabled$/i.test(name);

/** Identifiants (et alias `provides`) des mods du modpack installe. */
async function packIds(instanceDir) {
  const ids = new Map();
  const dir = path.join(instanceDir, 'mods');
  const names = await fsp.readdir(dir).catch(() => []);
  for (const name of names) {
    if (!isJar(name)) continue;
    const info = await jarInfo(path.join(dir, name)).catch(() => null);
    if (!info) continue;
    for (const id of [info.id, ...info.provides]) ids.set(id, info.name);
  }
  return ids;
}

/**
 * Mods personnels, actifs ou non, avec ce qui les empecherait de se charger.
 * `policy` : voir customPolicy ; sans elle, aucune liste ne s'applique.
 */
async function listCustom(instanceDir, policy = null) {
  const dir = persoDir(instanceDir);
  const names = await fsp.readdir(dir).catch(() => []);
  const pack = await packIds(instanceDir);
  const out = [];
  for (const name of names) {
    if (!isJar(name) && !isDisabledJar(name)) continue;
    const file = path.join(dir, name);
    const st = await fsp.stat(file).catch(() => null);
    if (!st?.isFile()) continue;
    const info = await jarInfo(file).catch(() => null);
    const clash = info ? [info.id, ...info.provides].find((id) => pack.has(id)) : null;
    const sha256 = policy?.restricted ? await sha256Of(file, st) : null;
    out.push({
      file: name,
      enabled: isJar(name),
      size: st.size,
      id: info?.id || null,
      name: info?.name || name.replace(/\.disabled$/i, ''),
      version: info?.version || null,
      description: info?.description || '',
      problem: !info ? 'Pas un mod Fabric : il ne sera pas chargé'
        : clash ? `Déjà fourni par le modpack (${pack.get(clash)}) : il ne sera pas chargé`
          : !listed(policy, sha256) ? 'Pas dans la liste des mods permis par le serveur : il ne sera pas chargé' : null,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
}

/** Nom de fichier sur, sans dossier ni caractere reserve par Windows. */
function safeName(name) {
  const base = path.basename(String(name)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return base && !/^\.+$/.test(base) ? base : null;
}

/**
 * Copie des jars choisis par le joueur. Un mod deja present parmi les siens
 * est remplace (mise a jour) ; un mod que le modpack fournit est refuse.
 */
async function addCustom(instanceDir, sources, policy = null) {
  const dir = persoDir(instanceDir);
  await fsp.mkdir(dir, { recursive: true });
  const pack = await packIds(instanceDir);
  const mine = await listCustom(instanceDir);
  const added = [];
  const refused = [];

  for (const src of sources) {
    const label = path.basename(String(src));
    const name = safeName(label);
    const st = await fsp.stat(src).catch(() => null);
    if (!name || !isJar(name) || !st?.isFile()) { refused.push({ name: label, reason: 'ce n’est pas un fichier .jar' }); continue; }
    if (st.size > MAX_JAR) { refused.push({ name: label, reason: 'fichier trop lourd' }); continue; }
    const info = await jarInfo(src).catch(() => null);
    if (!info) { refused.push({ name: label, reason: 'ce n’est pas un mod Fabric' }); continue; }
    const clash = [info.id, ...info.provides].find((id) => pack.has(id));
    if (clash) { refused.push({ name: info.name, reason: `déjà fourni par le modpack (${pack.get(clash)})` }); continue; }
    if (policy?.restricted && !listed(policy, await sha256Of(src, st))) {
      refused.push({ name: info.version ? `${info.name} ${info.version}` : info.name, reason: 'cette version n’est pas dans la liste des mods permis par le serveur' });
      continue;
    }

    // Meme mod deja la, sous un autre nom : c'est une mise a jour, l'ancien part.
    const old = mine.find((m) => m.id === info.id);
    const target = path.join(dir, old && !old.enabled ? `${name}${DISABLED}` : name);
    if (path.resolve(src) !== path.resolve(target)) await fsp.copyFile(src, target);
    if (old && path.join(dir, old.file) !== target) await fsp.rm(path.join(dir, old.file), { force: true });
    added.push({ name: info.name, updated: !!old });
    mine.push({ file: path.basename(target), id: info.id, enabled: !old || old.enabled });
  }
  return { added, refused };
}

/** Un fichier de la liste, jamais un chemin venu d'ailleurs. */
async function customFile(instanceDir, file) {
  const list = await fsp.readdir(persoDir(instanceDir)).catch(() => []);
  if (!list.includes(file) || (!isJar(file) && !isDisabledJar(file))) throw new Error('Mod introuvable');
  return path.join(persoDir(instanceDir), file);
}

async function setCustom(instanceDir, file, enabled) {
  const from = await customFile(instanceDir, file);
  const to = enabled ? from.replace(/\.disabled$/i, '') : (isJar(file) ? `${from}${DISABLED}` : from);
  if (to !== from) await fsp.rename(from, to);
  return path.basename(to);
}

/**
 * Mods personnels a charger : les actifs, moins ceux que le modpack fournit
 * deja. `skipped` dit lesquels ont ete ecartes, pour le journal.
 */
async function launchList(instanceDir, policy = null) {
  const jars = [];
  const skipped = [];
  if (policy && !policy.allow) return { jars, skipped };
  for (const m of await listCustom(instanceDir, policy)) {
    if (!m.enabled) continue;
    if (m.problem) { skipped.push(`${m.name} (${m.problem})`); continue; }
    jars.push(path.join(persoDir(instanceDir), m.file));
  }
  return { jars, skipped };
}

module.exports = {
  PERSO,
  persoDir,
  jarInfo,
  zipNames,
  packIds,
  loadChoices,
  saveChoice,
  isOn,
  applyChoices,
  customPolicy,
  listCustom,
  addCustom,
  customFile,
  setCustom,
  launchList,
};
