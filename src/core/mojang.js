'use strict';
const path = require('node:path');
const fsp = require('node:fs/promises');
const { getJSON, download, runAll, exists } = require('./net');
const { allowed, javaPlatform } = require('./rules');

const VERSION_MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const JAVA_MANIFEST = 'https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json';
const RESOURCES = 'https://resources.download.minecraft.net';

async function versionJSON(id) {
  const manifest = await getJSON(VERSION_MANIFEST);
  const entry = manifest.versions.find((v) => v.id === id);
  if (!entry) throw new Error(`Version Minecraft inconnue : ${id}`);
  return getJSON(entry.url);
}

/** Libs retenues pour cet OS. Les jars natives-<os> restent des libs ordinaires
 *  depuis 1.19 : LWJGL extrait lui-meme ses binaires au demarrage. */
function usableLibraries(version) {
  return (version.libraries || []).filter((l) => allowed(l.rules) && l.downloads?.artifact);
}

async function downloadClient(version, dir, { file } = {}) {
  const jar = path.join(dir, `${version.id}.jar`);
  const { url, sha1, size } = version.downloads.client;
  await download(url, jar, { sha1, size, track: file?.() });
  return jar;
}

async function downloadLibraries(version, libsDir, { concurrency, onProgress, file, full = false }) {
  const libs = usableLibraries(version);
  const verify = full ? 'hash' : 'size';
  const tasks = libs.map((l) => () => {
    const a = l.downloads.artifact;
    return download(a.url, path.join(libsDir, a.path), { sha1: a.sha1, size: a.size, track: file?.(), verify });
  });
  await runAll(tasks, concurrency, (done, total) => onProgress?.({ phase: 'libraries', done, total }));
  return libs.map((l) => path.join(libsDir, l.downloads.artifact.path));
}

/**
 * Ressources du jeu, adressees par hash : objects/<2 premiers caracteres>/<hash>.
 *
 * Elles sont nombreuses (5 000 fichiers, 460 Mo) et ne changent jamais pour un
 * index donne. Les reparcourir a chaque lancement coutait une trentaine de
 * secondes pour ne rien apprendre. Trois niveaux, donc :
 *
 *   - index deja verifie entierement : on controle un echantillon et on passe ;
 *   - sinon : existence et taille, sans relire le contenu ;
 *   - `full` : tout est rehashe, c'est ce que fait le bouton Reparer.
 */
async function downloadAssets(version, paths, { concurrency, onProgress, file, full = false }) {
  const idx = version.assetIndex;
  const indexFile = path.join(paths.assetIndexes, `${idx.id}.json`);
  await download(idx.url, indexFile, { sha1: idx.sha1, size: idx.size });
  const index = JSON.parse(await fsp.readFile(indexFile, 'utf8'));

  const objects = Object.values(index.objects);
  const rel = (o) => `${o.hash.slice(0, 2)}/${o.hash}`;
  const stamp = path.join(paths.assets, '.verified.json');

  if (!full && await alreadyComplete(stamp, idx.id, objects, paths)) {
    onProgress?.({ phase: 'assets', done: objects.length, total: objects.length });
    return idx.id;
  }

  const tasks = objects.map((o) => () => download(
    `${RESOURCES}/${rel(o)}`,
    path.join(paths.assetObjects, rel(o)),
    { sha1: o.hash, size: o.size, track: file?.(), verify: full ? 'hash' : 'size' },
  ));
  await runAll(tasks, concurrency, (done, total) => onProgress?.({ phase: 'assets', done, total }));

  // Les autres index restent notes : le dossier sert a plusieurs versions du jeu.
  const prev = await fsp.readFile(stamp, 'utf8').then(JSON.parse, () => ({}));
  await fsp.writeFile(stamp, JSON.stringify({ ...(prev && typeof prev === 'object' ? prev : {}), [idx.id]: { count: objects.length, at: Date.now() } }));
  return idx.id;
}

/**
 * L'index a-t-il deja ete verifie en entier, et rien n'a-t-il disparu depuis ?
 *
 * Chaque fichier attendu est cherche par son nom, avec sa taille. Un simple
 * comptage du dossier ne suffisait pas : des `.part` laisses par un
 * telechargement coupe, ou les fichiers d'un autre index (le dossier est
 * partage entre versions), comblaient le total. Une joueuse s'est ainsi
 * retrouvee sans aucun fichier de langue, bloquee en anglais. Cinq mille
 * `stat` tiennent en une fraction de seconde : le contenu n'est pas relu.
 */
async function alreadyComplete(stamp, indexId, objects, paths) {
  let mark;
  try { mark = JSON.parse(await fsp.readFile(stamp, 'utf8')); } catch { return false; }
  if (mark?.[indexId]?.count !== objects.length) return false;

  let complete = true;
  await runAll(objects.map((o) => async () => {
    if (!complete) return;
    const st = await fsp.stat(path.join(paths.assetObjects, o.hash.slice(0, 2), o.hash)).catch(() => null);
    if (!st?.isFile() || st.size !== o.size) complete = false;
  }), 32);
  return complete;
}

/**
 * Le JRE vient de Mojang plutot que du systeme : c'est le seul moyen d'etre sur
 * que tout le monde tourne sur la version que le jeu attend (26.3 exige Java 25).
 */
async function ensureJava(component, javaRoot, { concurrency, onProgress, file, full = false }) {
  const platform = javaPlatform();
  const all = await getJSON(JAVA_MANIFEST);
  const entry = all[platform]?.[component]?.[0];
  if (!entry) throw new Error(`Aucun runtime ${component} pour ${platform}`);

  const dir = path.join(javaRoot, component);
  const files = (await getJSON(entry.manifest.url)).files;
  const names = Object.keys(files);

  const tasks = names.map((rel) => async () => {
    const f = files[rel];
    const dest = path.join(dir, rel);
    if (f.type === 'directory') return fsp.mkdir(dest, { recursive: true });
    if (f.type === 'link') {
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      return fsp.symlink(f.target, dest).catch(() => {});
    }
    const raw = f.downloads.raw;
    await download(raw.url, dest, { sha1: raw.sha1, size: raw.size, track: file?.(), verify: full ? 'hash' : 'size' });
    if (f.executable && process.platform !== 'win32') await fsp.chmod(dest, 0o755);
  });
  await runAll(tasks, concurrency, (done, total) => onProgress?.({ phase: 'java', done, total }));

  return javaBin(dir);
}

function javaBin(dir) {
  const exe = process.platform === 'win32' ? 'javaw.exe' : 'java';
  return process.platform === 'darwin'
    ? path.join(dir, 'jre.bundle', 'Contents', 'Home', 'bin', exe)
    : path.join(dir, 'bin', exe);
}

/** Taille de Java s'il n'est pas encore la, 0 sinon. Sert a annoncer le poids d'une installation. */
async function javaMissingBytes(component, javaRoot) {
  if (await exists(javaBin(path.join(javaRoot, component)))) return 0;
  const all = await getJSON(JAVA_MANIFEST);
  const entry = all[javaPlatform()]?.[component]?.[0];
  if (!entry) return 0;
  const files = (await getJSON(entry.manifest.url)).files;
  return Object.values(files).reduce((n, f) => n + (f.downloads?.raw?.size || 0), 0);
}

module.exports = { versionJSON, usableLibraries, downloadClient, downloadLibraries, downloadAssets, ensureJava, javaMissingBytes };
