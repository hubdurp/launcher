'use strict';
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

/**
 * Reprise des reglages d'une autre installation de Minecraft.
 *
 * Un joueur qui arrive d'un autre launcher retrouve un jeu en QWERTY, a la
 * sensibilite par defaut. On ne recopie pas son `options.txt` entier : les
 * reglages graphiques sont ceux du modpack, et un fichier venu d'ailleurs peut
 * pointer des packs de ressources absents. Seuls les reglages qui tiennent au
 * joueur passent : touches, souris, champ de vision, volumes, langue.
 */
const KEEP = [
  /^key_/,
  /^soundCategory_/,
  /^(mouseSensitivity|mouseWheelSensitivity|rawMouseInput|invertYMouse|invertXMouse|discrete_mouse_scroll)$/,
  /^(fov|fovEffectScale|gamma|guiScale|lang|autoJump|toggleCrouch|toggleSprint|sprintWindow)$/,
  /^(chatScale|chatOpacity|textBackgroundOpacity|chatLineSpacing|darkMojangStudiosBackground)$/,
];
/** Touches au format actuel du jeu (depuis la 1.13) : un ancien code numerique serait mal relu. */
const KEY_VALUE = /^key\.(keyboard|mouse)\.[a-z0-9.]+$/;

const kept = (name, value) => KEEP.some((re) => re.test(name)) && (!name.startsWith('key_') || KEY_VALUE.test(value));

function parse(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) out.push([line.slice(0, i), line.slice(i + 1)]);
  }
  return out;
}

async function dirs(parent) {
  const entries = await fsp.readdir(parent, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

/**
 * Dossiers de jeu des autres installations de Minecraft sur ce PC : les autres
 * serveurs de ce launcher (`others` : [{ id, name, dir }]), le launcher
 * officiel, Modrinth, CurseForge et Prism. Sert aux reglages comme aux packs.
 */
async function installations(others = []) {
  const home = os.homedir();
  const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const found = [];
  const add = (key, label, dir) => found.push({ key, label, dir });

  for (const o of others) add(`hub:${o.id}`, `${o.name} (ce launcher)`, o.dir);
  add('minecraft', 'Launcher Minecraft officiel', path.join(appdata, '.minecraft'));

  const groups = [
    ['modrinth', 'Modrinth', path.join(appdata, 'ModrinthApp', 'profiles'), ['']],
    ['modrinth-old', 'Modrinth', path.join(appdata, 'com.modrinth.theseus', 'profiles'), ['']],
    ['curseforge', 'CurseForge', path.join(home, 'curseforge', 'minecraft', 'Instances'), ['']],
    ['prism', 'Prism Launcher', path.join(appdata, 'PrismLauncher', 'instances'), ['.minecraft', 'minecraft']],
  ];
  for (const [key, label, parent, subs] of groups) {
    for (const name of await dirs(parent)) {
      for (const sub of subs) add(`${key}:${name}:${sub}`, `${label} · ${name}`, path.join(parent, name, sub));
    }
  }
  return found;
}

/** Installations dont on peut reprendre les reglages, la plus recemment utilisee d'abord. */
async function sources(others = []) {
  const found = (await installations(others)).map((i) => ({ key: i.key, label: i.label, file: path.join(i.dir, 'options.txt') }));
  const out = [];
  for (const s of found) {
    const st = await fsp.stat(s.file).catch(() => null);
    if (st?.isFile() && st.size > 0 && st.size < 1048576) out.push({ ...s, mtime: st.mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 8);
}

/** Fusionne les reglages du joueur de `sourceFile` dans `targetFile`. Rend le nombre de reglages repris. */
async function importInto(sourceFile, targetFile) {
  const source = parse(await fsp.readFile(sourceFile, 'utf8'));
  const wanted = new Map(source.filter(([n, v]) => kept(n, v)));
  if (!wanted.size) return 0;

  const existing = await fsp.readFile(targetFile, 'utf8').catch(() => null);
  let lines;
  if (existing === null) {
    // Fichier neuf : la ligne `version` de la source dit au jeu de quel format
    // il s'agit, il convertit lui-meme ce qui doit l'etre.
    const version = source.find(([n]) => n === 'version');
    lines = [...(version ? [version] : []), ...wanted];
  } else {
    const seen = new Set();
    lines = parse(existing).map(([n, v]) => {
      if (!wanted.has(n)) return [n, v];
      seen.add(n);
      return [n, wanted.get(n)];
    });
    for (const [n, v] of wanted) if (!seen.has(n)) lines.push([n, v]);
    // L'original reste a cote : un import regrette se defait a la main.
    await fsp.copyFile(targetFile, `${targetFile}.avant-import`).catch(() => {});
  }
  await fsp.mkdir(path.dirname(targetFile), { recursive: true });
  await fsp.writeFile(targetFile, `${lines.map(([n, v]) => `${n}:${v}`).join('\n')}\n`);
  return wanted.size;
}

/**
 * Reglages du jeu choisis dans le launcher, ecrits dans options.txt juste avant
 * le lancement. Seules ces cles changent ; un fichier absent (tout premier
 * lancement) est laisse au jeu, qui le cree avec sa ligne de version.
 *
 * `deja` tient les valeurs ecrites au lancement precedent de cette instance :
 * une cle que le launcher n'a pas changee depuis n'est pas reecrite, sinon une
 * limite d'images ou une distance reglee en jeu repartait a chaque lancement.
 * Renvoie les valeurs voulues, a garder pour le prochain appel.
 */
async function applyGameSettings(file, r = {}, deja = {}) {
  const text = await fsp.readFile(file, 'utf8').catch(() => null);
  if (text === null) return null;
  const voulu = new Map();
  if (Number.isFinite(r.renderDistance)) voulu.set('renderDistance', String(Math.max(2, Math.min(32, Math.round(r.renderDistance)))));
  if (Number.isFinite(r.simulationDistance)) voulu.set('simulationDistance', String(Math.max(5, Math.min(32, Math.round(r.simulationDistance)))));
  if (Number.isFinite(r.maxFps)) voulu.set('maxFps', String(Math.max(10, Math.min(260, Math.round(r.maxFps)))));
  if (typeof r.fullscreen === 'boolean') voulu.set('fullscreen', String(r.fullscreen));
  const valeurs = Object.fromEntries(voulu);
  for (const [n, v] of [...voulu]) if (deja && deja[n] === v) voulu.delete(n);
  if (!voulu.size) return valeurs;
  const vus = new Set();
  const lignes = parse(text).map(([n, v]) => {
    if (!voulu.has(n)) return [n, v];
    vus.add(n);
    return [n, voulu.get(n)];
  });
  for (const [n, v] of voulu) if (!vus.has(n)) lignes.push([n, v]);
  await fsp.writeFile(file, `${lignes.map(([n, v]) => `${n}:${v}`).join('\n')}\n`);
  return valeurs;
}

module.exports = { installations, sources, importInto, applyGameSettings };
