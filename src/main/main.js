'use strict';
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, safeStorage, session, shell, Tray } = require('electron');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { autoUpdater } = require('electron-updater');
const Store = require('electron-store');

const { install, estimate, STEPS, prepareUpdate } = require('../core/install');
const options = require('../core/options');
const logs = require('../core/logs');
const mods = require('../core/mods');
const pack = require('../core/pack');
const { createTracker } = require('../core/progress');
const { ensureUI } = require('../core/ui-update');
const { rootDir, layout } = require('../core/paths');
const { launch } = require('../core/launch');
const { ping } = require('../core/ping');
const pair = require('../core/pair');
const auth = require('../core/auth');
const hub = require('../core/hub');
const journal = require('../core/journal');
const guide = require('../core/guide');
const diagnostic = require('../core/diagnostic');
const { redact } = require('../core/redact');
const discord = require('../core/discord');
const modrinth = require('../core/modrinth');
const packs = require('../core/packs');
const telemetry = require('../core/telemetry');
const net = require('../core/net');
const NOUVEAUTES = require('../nouveautes.json');

const cfg = require('../../config/pack.json');
// Comptes de la version installee dans %APPDATA%\\launcher (nom interne du
// paquet). Le launcher de developpement a son propre fichier : sans cela, un
// essai en local modifiait les comptes du joueur qui utilise la version installee.
const store = new Store(app.isPackaged ? {} : { cwd: 'dev' });

// Dossier des donnees choisi par le joueur (second disque...). Disque debranche :
// on retombe sur le dossier par defaut plutot que de ne plus rien ouvrir.
const DOSSIER_DEFAUT = process.env.LAUNCHER_DATA_DIR || null;
if (!DOSSIER_DEFAUT && store.get('dataDir')) {
  if (fs.existsSync(store.get('dataDir'))) process.env.LAUNCHER_DATA_DIR = store.get('dataDir');
}

// Une seule instance : avec la zone de notification, relancer le launcher doit
// ramener la fenetre cachee, pas en ouvrir une seconde.
// En developpement, pas de verrou : on doit pouvoir essayer a cote du launcher installe.
const verrou = app.isPackaged ? app.requestSingleInstanceLock() : true;
if (!verrou) app.quit();
app.on('second-instance', () => montrer());

// Bac a sable impose a tout rendu, avant `ready` comme Electron l'exige : une
// fenetre ouverte plus tard sans `sandbox: true` ne pourra pas en sortir par oubli.
app.enableSandbox();

/** Seuls les liens web partent vers le navigateur : ni file:, ni ms-settings:, ni protocole d'application. */
const lienWeb = (url) => typeof url === 'string' && /^https?:\/\//i.test(url);
function ouvrirLien(url) {
  if (lienWeb(url)) shell.openExternal(url);
  else journal.write('info', `lien refuse : ${String(url).slice(0, 60)}`);
}

// Tout contenu web cree, present ou futur : pas de <webview>, pas de fenetre
// surgissante, pas de navigation hors des fichiers locaux de l'interface. Une
// page detournee ne doit pouvoir ni charger un site distant avec le preload,
// ni s'en echapper par un cadre.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
  contents.setWindowOpenHandler(({ url }) => { ouvrirLien(url); return { action: 'deny' }; });
  const local = (e) => { if (!String(e.url || '').startsWith('file:')) e.preventDefault(); };
  contents.on('will-navigate', local);
  contents.on('will-frame-navigate', local);
  contents.on('will-redirect', local);
});

let win = null;

/*
 * Toute commande doit venir du cadre principal de NOTRE fenetre, chargee depuis
 * le disque. Une seule fenetre existe et les cadres sont bloques par la CSP :
 * c'est une defense de plus, pour qu'un ajout futur (fenetre, cadre) n'ouvre
 * pas les commandes natives par megarde. Pose avant tout enregistrement, chat.js compris.
 */
function expediteurSur(e) {
  const frame = e?.senderFrame;
  return Boolean(win && !win.isDestroyed() && e.sender === win.webContents
    && frame && frame === win.webContents.mainFrame && String(frame.url).startsWith('file:'));
}
for (const methode of ['handle', 'handleOnce']) {
  const origine = ipcMain[methode].bind(ipcMain);
  ipcMain[methode] = (canal, fn) => origine(canal, (e, ...args) => {
    if (!expediteurSur(e)) throw new Error('Expéditeur refusé');
    return fn(e, ...args);
  });
}
{
  const origine = ipcMain.on.bind(ipcMain);
  ipcMain.on = (canal, fn) => origine(canal, (e, ...args) => {
    if (!expediteurSur(e)) { e.returnValue = null; return undefined; }
    return fn(e, ...args);
  });
}

/**
 * Envoi a l'interface, sans effet si la fenetre n'existe plus. `win?.` ne suffit
 * pas : une fenetre fermee reste un objet detruit, et un minuteur encore actif
 * (avancement d'une installation, pouls du HUB) relancait l'exception
 * « Object has been destroyed » a chaque tic, en boucle de boites d'erreur.
 */
function toWin(channel, payload) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(channel, payload);
}
let account = null;
let running = null;
/**
 * Ce que fait le launcher pour un serveur : `install`, `starting` (Java lance,
 * fenetre du jeu pas encore la) ou `playing`. L'interface s'en sert pour
 * retrouver son etat apres un rechargement, et pour ne rien lancer en double.
 */
let activity = null;

// Nom du dossier de donnees derive du nom de l'application, sans espaces : le
// nom affiche en contient, et un chemin avec espaces n'a rien a faire dans les
// arguments de Java.
const APP_ID = app.isPackaged ? '.launcher-hub-du-rp' : `.${app.getName().toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

// Ne jamais deplacer le dossier de donnees de l'application (app.setPath
// 'userData') : la cle qui chiffre les jetons des comptes y est rangee. Un
// deplacement rend illisibles tous les jetons deja enregistres (constate en
// 0.1.7 : sessions Microsoft impossibles a renouveler). Le dossier est celui du
// nom interne du paquet, %APPDATA%\\launcher, depuis la premiere version.

/* ----------------------------------------------------------- instances */

/**
 * Les instances viennent du hub, qui ne rend que celles ouvertes au joueur.
 * La derniere liste recue est gardee : sans reseau, le joueur retrouve ses
 * serveurs et peut lancer ce qui est deja installe.
 *
 * En mode developpement (compte fictif), la liste de la configuration locale
 * sert a la place, faute de hub.
 */
const localMode = () => cfg.auth.mode === 'offline';
const instances = () => (localMode() ? cfg.instances || [] : store.get('instancesCache', []));

/** Plafond de memoire du jeu : ce que le PC peut donner en laissant 2 Go a Windows. */
const ramPlafond = () => Math.max(4, Math.min(32, Math.round(os.totalmem() / 1024 ** 3) - 2));

/**
 * Memoire du jeu pour une instance. Le reglage du launcher vaut pour toutes, sauf quand le HUB
 * en fixe un pour l'instance (`ram: { min, default }`) : un modpack lourd ne demarre pas sous
 * son minimum, Java s'arrete en plein chargement. Le joueur regle alors la memoire de cette
 * instance a part, jamais sous le minimum ; tant qu'il n'y a pas touche, il part du defaut,
 * dans la limite de son PC.
 */
function ramPour(instance) {
  const brute = store.get('ram', cfg.ram);
  // Un reglage fractionnaire deja enregistre (versions precedentes) est arrondi ici.
  const globale = { ...brute, min: Math.round(Number(brute?.min) || 2), max: Math.round(Number(brute?.max) || 6) };
  const regle = instance?.ram;
  if (!regle || (!regle.min && !regle.default)) return { ...globale, propre: false };
  const min = Number(regle.min) || 0;
  const choisie = Number(store.get(`ramInstance.${instance.id}`)) || 0;
  let max = choisie || Math.max(globale.max, Math.min(Number(regle.default) || 0, ramPlafond()));
  if (max < min) max = min;
  max = Math.round(max);
  return { min: Math.min(globale.min || 2, max), max, propre: true, plancher: min || null };
}

const hubToken = () => decrypt(store.get('hubToken'));

function forgetHub() {
  store.delete('hubToken');
  store.delete('hubProfile');
  store.delete('instancesCache');
  store.delete('newsCache');
}

/**
 * Profil du HUB : l'identite du joueur (Discord), qui le connecte au launcher
 * et lui ouvre ses serveurs. Les comptes de jeu, eux, sont ses comptes
 * Microsoft.
 */
const hubProfile = () => store.get('hubProfile') || null;

/** Connecte au launcher : un profil du HUB, ou le compte fictif en developpement. */
const loggedIn = () => (localMode() ? readAccounts().some((a) => a.type === 'offline') : Boolean(hubToken()));

/** Rend d'ou vient la liste : `hub`, `cache` (hub injoignable) ou `none`. */
async function syncInstances() {
  if (localMode()) return 'local';
  const token = hubToken();
  if (!token) return 'none';
  try {
    const [list, profile] = await Promise.all([
      hub.fetchInstances(cfg.auth.hubUrl, token),
      hub.fetchProfile(cfg.auth.hubUrl, token),
    ]);
    store.set('instancesCache', list);
    store.set('hubProfile', profile);
    return 'hub';
  } catch (err) {
    if (err instanceof hub.HubTokenError) {
      // Jeton revoque ou perime : les instances ne sont plus garanties, on les
      // retire plutot que d'afficher des serveurs qui refuseront le pack.
      forgetHub();
      return 'none';
    }
    return store.get('instancesCache') ? 'cache' : 'none';
  }
}

const currentId = () => {
  const saved = store.get('instance');
  return instances().some((i) => i.id === saved) ? saved : instances()[0]?.id;
};

/**
 * Une instance complete : ses champs propres priment sur les reglages communs.
 * C'est ce que `install()` attend, et ca evite de dupliquer la concurrence ou
 * les dossiers proteges dans chaque entree de la configuration.
 */
function resolveInstance(id = currentId()) {
  const instance = instances().find((i) => i.id === id);
  if (!instance) throw new Error(`Instance inconnue : ${id}`);
  const token = hubToken();
  // Ce qui touche au disque, a l'authentification ou au nettoyage ne vient jamais
  // du HUB : un HUB compromis ne doit pas pouvoir faire effacer %APPDATA% ni
  // detourner la connexion. Les versions sont des numeros, le pack vient du HUB lui-meme.
  const VERSION = /^[0-9][0-9A-Za-z.+-]{0,40}$/;
  if (!VERSION.test(String(instance.minecraft || '')) || !(instance.loader === 'latest' || VERSION.test(String(instance.loader || '')))) {
    throw new Error(`Version invalide pour ${id}`);
  }
  const origine = new URL(cfg.auth.hubUrl).origin;
  let packBaseUrl = '';
  if (instance.packBaseUrl) {
    const u = new URL(instance.packBaseUrl);
    // Le jeton du joueur part avec chaque requete du pack : jamais hors du HUB.
    if (u.origin !== origine) throw new Error(`Adresse de pack refusee pour ${id}`);
    packBaseUrl = u.href.replace(/\/+$/, '');
  }
  return {
    ...cfg,
    ...instance,
    keepFolders: cfg.keepFolders,
    strictFolders: cfg.strictFolders,
    allowedHashes: cfg.allowedHashes,
    archiveThreshold: cfg.archiveThreshold,
    concurrency: cfg.concurrency,
    auth: cfg.auth,
    ui: cfg.ui,
    ram: cfg.ram,
    packBaseUrl,
    appId: APP_ID,
    packHeaders: token && packBaseUrl ? { Authorization: `Bearer ${token}` } : {},
  };
}

/* ------------------------------------------------------ mods du launcher */

/**
 * Mod du titre de fenetre, embarque dans le launcher.
 *
 * Java ne lit pas l'archive de l'application : on le recopie a cote des donnees
 * de jeu, seulement quand son contenu a change, puis Fabric le charge par
 * `fabric.addMods`, en plus du modpack et sans y toucher.
 *
 * Il exige Minecraft 26.1 ou plus : sur une version plus ancienne (1.21.11 de
 * La Place Cachee), Fabric refuserait de demarrer. On le laisse alors de cote.
 */
async function launcherMods(minecraft) {
  const [majeur = 0, mineur = 0] = String(minecraft || '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  if (majeur < 26 || (majeur === 26 && mineur < 1)) return [];
  const source = path.join(__dirname, '..', 'mods', 'hub-title.jar');
  const target = path.join(rootDir(APP_ID), 'launcher-mods', 'hub-title.jar');
  try {
    const wanted = await fsp.readFile(source);
    const current = await fsp.readFile(target).catch(() => null);
    if (!current || !current.equals(wanted)) {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, wanted);
    }
    return [target];
  } catch {
    // Sans le mod, le jeu se lance quand meme, avec le titre de Minecraft.
    return [];
  }
}

/**
 * Mods personnels du joueur, si le serveur les permet. Ceux que le modpack
 * fournit deja sont ecartes : Fabric refuserait de demarrer.
 */
async function customMods(instance, installed) {
  if (!installed.allowCustomMods) return [];
  // Sans politique lisible, rien de personnel n'est charge : mieux vaut un mod
  // en moins qu'un refus du serveur a la connexion.
  const { jars, skipped } = await mods.launchList(installed.paths.instance, installed.customPolicy || { allow: false })
    .catch(() => ({ jars: [], skipped: [] }));
  if (jars.length) journal.write('jeu', `${jars.length} mod(s) personnel(s) charge(s) pour ${instance.id}`);
  for (const s of skipped) journal.write('jeu', `mod personnel ecarte : ${s}`);
  return jars;
}

/* ------------------------------------------------------ page des mods */

/**
 * Ce que montre la page Mods d'un serveur : ses mods optionnels (lus dans le
 * manifeste du HUB, ou dans la derniere copie si le HUB ne repond pas) et les
 * mods personnels du joueur.
 */
async function modsView(id) {
  const instance = resolveInstance(id);
  const paths = layout(id, APP_ID);
  let remote = null;
  let offline = false;
  if (instance.packBaseUrl) {
    try {
      remote = await pack.fetchManifest(instance.packBaseUrl, paths.manifest, { headers: instance.packHeaders });
    } catch {
      offline = true;
      const saved = await fsp.readFile(paths.manifest, 'utf8').then(JSON.parse, () => null);
      if (saved) remote = { files: saved.files || {}, mods: saved.mods || { allowCustom: false, optional: [] } };
    }
  }
  const optional = remote?.mods?.optional || [];
  const choices = await mods.loadChoices(paths.instance);
  const policy = mods.customPolicy(remote?.mods);
  return {
    name: instance.name,
    offline,
    running: activity?.id === id,
    allowCustom: remote?.mods?.allowCustom === true,
    // Liste des mods permis, quand le serveur en tient une : montree au joueur.
    allowed: policy.restricted ? policy.list : null,
    optional: optional.map((m) => ({
      key: m.key,
      name: m.name,
      description: m.description || '',
      enabled: mods.isOn(m, choices),
      default: m.default !== false,
    })),
    custom: await mods.listCustom(paths.instance, policy),
  };
}

/**
 * Politique des mods personnels d'apres la derniere copie du manifeste, que
 * modsView vient de rafraichir en ouvrant la fenetre. Sans copie, aucun
 * filtre : le lancement, lui, relit le manifeste du HUB.
 */
async function savedPolicy(id) {
  const saved = await fsp.readFile(layout(id, APP_ID).manifest, 'utf8').then(JSON.parse, () => null);
  return saved ? mods.customPolicy(saved.mods) : null;
}

/** Les fichiers d'un mod ne bougent pas pendant que le jeu les tient ouverts. */
function notWhilePlaying(id) {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
  if (activity?.id === id) throw new Error('Fermez le jeu avant de changer ses mods');
}

ipcMain.handle('mods:view', (_e, id) => modsView(id));

ipcMain.handle('mods:optional', async (_e, id, key, enabled) => {
  notWhilePlaying(id);
  await mods.saveChoice(layout(id, APP_ID).instance, key, enabled === true);
  journal.write('jeu', `mod optionnel ${key} ${enabled ? 'active' : 'desactive'} pour ${id}`);
  return modsView(id);
});

/*
 * Fichiers deposes sur la page. Le preload signale chaque chemin rendu par
 * webUtils.getPathForFile, qui n'existe que pour un vrai fichier lache par le
 * joueur : la page ne peut pas en fabriquer. Un chemin qui arrive sans etre passe
 * par la (page detournee qui invente « C:\\...\\x.jar ») est ignore : le joueur
 * choisit alors lui-meme dans le selecteur de Windows.
 */
const deposes = new Map();
ipcMain.on('files:dropped', (e, chemin) => {
  e.returnValue = true;
  if (!win || e.sender.id !== win.webContents.id || typeof chemin !== 'string' || !chemin) return;
  const maintenant = Date.now();
  for (const [k, fin] of deposes) if (fin < maintenant) deposes.delete(k);
  if (deposes.size < 500) deposes.set(path.resolve(chemin), maintenant + 5 * 60 * 1000);
});

/**
 * Chemins venus de la page : seuls ceux deposes passent. L'ancienne confirmation
 * des autres ne montrait que le nom du fichier : « \\hote\x\sodium.jar » se
 * lisait « sodium.jar », le joueur acceptait, et le jar s'executait au lancement
 * suivant (le simple acces au chemin reseau livrait en plus l'empreinte NTLM).
 * Rend null quand rien ne reste : l'appelant ouvre alors le selecteur natif.
 */
function cheminsDeposes(files) {
  const maintenant = Date.now();
  const ok = files.filter((f) => (deposes.get(path.resolve(f)) || 0) >= maintenant);
  for (const f of files) deposes.delete(path.resolve(f));
  if (ok.length < files.length) journal.write('jeu', `${files.length - ok.length} chemin(s) non deposes ignores`);
  return ok.length ? ok : null;
}

/** Ajout par le selecteur de fichiers, ou par des fichiers deposes sur la page. */
ipcMain.handle('mods:add', async (_e, id, dropped) => {
  notWhilePlaying(id);
  let files = Array.isArray(dropped) ? dropped.filter((f) => typeof f === 'string') : null;
  if (files) files = cheminsDeposes(files.slice(0, 100));
  if (!files) {
    const pick = await dialog.showOpenDialog(win, {
      title: 'Ajouter des mods',
      buttonLabel: 'Ajouter',
      filters: [{ name: 'Mods Fabric', extensions: ['jar'] }],
      properties: ['openFile', 'multiSelections'],
    });
    if (pick.canceled) return { added: [], refused: [], view: await modsView(id) };
    files = pick.filePaths;
  }
  const r = await mods.addCustom(layout(id, APP_ID).instance, files.slice(0, 100), await savedPolicy(id));
  journal.write('jeu', `mods personnels de ${id} : ${r.added.length} ajoute(s), ${r.refused.length} refuse(s)`);
  return { ...r, view: await modsView(id) };
});

ipcMain.handle('mods:toggle', async (_e, id, file, enabled) => {
  notWhilePlaying(id);
  await mods.setCustom(layout(id, APP_ID).instance, String(file), enabled === true);
  return modsView(id);
});

/** Un mod retire part a la corbeille : une erreur de clic se rattrape. */
ipcMain.handle('mods:remove', async (_e, id, file) => {
  notWhilePlaying(id);
  const target = await mods.customFile(layout(id, APP_ID).instance, String(file));
  await shell.trashItem(target).catch(() => fsp.rm(target, { force: true }));
  journal.write('jeu', `mod personnel ${path.basename(target)} retire de ${id}`);
  return modsView(id);
});

/* Mises a jour des mods personnels par Modrinth (core/modrinth.js). */
const modUpdates = new Map();

ipcMain.handle('mods:updates', async (_e, id) => {
  const instance = resolveInstance(id);
  const dir = layout(id, APP_ID).instance;
  const files = (await mods.listCustom(dir)).map((m) => ({ file: m.file, path: path.join(mods.persoDir(dir), m.file) }));
  const found = await modrinth.checkUpdates(files, { minecraft: instance.minecraft });
  // Une version que le serveur n'a pas encore permise ne se propose pas :
  // l'installer ferait sauter le mod au prochain lancement.
  const policy = await savedPolicy(id);
  if (policy?.restricted) {
    for (const [f, u] of Object.entries(found)) if (!policy.sha1.has(String(u.sha1).toLowerCase())) delete found[f];
  }
  modUpdates.set(id, found);
  return Object.fromEntries(Object.entries(found).map(([f, u]) => [f, { version: u.version, size: u.size }]));
});

/** Une mise a jour (`file`), ou toutes celles trouvees a la derniere verification. */
ipcMain.handle('mods:update', async (_e, id, file) => {
  notWhilePlaying(id);
  const found = modUpdates.get(id) || {};
  const targets = file ? [String(file)] : Object.keys(found);
  const dir = layout(id, APP_ID).instance;
  const tmp = path.join(rootDir(APP_ID), 'cache', 'modrinth', randomUUID());
  const done = [];
  const failed = [];
  try {
    for (const f of targets) {
      const u = found[f];
      if (!u) continue;
      try {
        const jar = await modrinth.fetchUpdate(u, tmp);
        const r = await mods.addCustom(dir, [jar], await savedPolicy(id));
        if (r.added.length) { done.push(`${r.added[0].name} ${u.version}`); delete found[f]; }
        for (const x of r.refused) failed.push(`${x.name} : ${x.reason}`);
      } catch (err) {
        failed.push(`${f} : ${err.message}`);
      }
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  journal.write('jeu', `mods personnels de ${id} mis a jour : ${done.length}, echecs : ${failed.length}`);
  return { done, failed, view: await modsView(id) };
});

/* ---------------------------------------------- packs de textures, shaders */

/** Fichiers du modpack, d'apres la derniere copie du manifeste : ses packs ne se retirent pas d'ici. */
async function packFiles(id) {
  const saved = await fsp.readFile(layout(id, APP_ID).manifest, 'utf8').then(JSON.parse, () => null);
  return new Set(Object.keys(saved?.files || {}));
}

async function packsView(id, kind) {
  const dir = layout(id, APP_ID).instance;
  const view = { kind, packs: await packs.list(dir, kind, await packFiles(id)) };
  if (kind === 'shaders') {
    // Les shaders passent par Iris : sans lui, rien ne s'affichera en jeu.
    const ids = await mods.packIds(dir).catch(() => new Map());
    const perso = await mods.listCustom(dir, await savedPolicy(id)).catch(() => []);
    view.iris = ids.has('iris') || perso.some((m) => m.enabled && !m.problem && m.id === 'iris');
  }
  return view;
}

const knownInstance = (id) => {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
};
const packKind = (kind) => {
  if (!packs.KINDS[kind]) throw new Error('Type de pack inconnu');
  return kind;
};
const packInstalls = (id) => options.installations(
  instances().filter((i) => i.id !== id).map((i) => ({ id: i.id, name: i.name, dir: layout(i.id, APP_ID).instance })),
);

ipcMain.handle('packs:view', (_e, id, kind) => { knownInstance(id); return packsView(id, packKind(kind)); });

ipcMain.handle('packs:add', async (_e, id, kind, dropped) => {
  knownInstance(id);
  packKind(kind);
  let files = Array.isArray(dropped) ? dropped.filter((f) => typeof f === 'string') : null;
  if (files) files = cheminsDeposes(files.slice(0, 50));
  if (!files) {
    const pick = await dialog.showOpenDialog(win, {
      title: kind === 'shaders' ? 'Ajouter des shaders' : 'Ajouter des packs de textures',
      buttonLabel: 'Ajouter',
      filters: [{ name: 'Archives .zip', extensions: ['zip'] }],
      properties: ['openFile', 'multiSelections'],
    });
    if (pick.canceled) return { added: [], refused: [], view: await packsView(id, kind) };
    files = pick.filePaths;
  }
  const r = await packs.add(layout(id, APP_ID).instance, kind, files.slice(0, 50), await packFiles(id));
  journal.write('jeu', `${kind} de ${id} : ${r.added.length} ajoute(s), ${r.refused.length} refuse(s)`);
  return { ...r, view: await packsView(id, kind) };
});

ipcMain.handle('packs:remove', async (_e, id, kind, file) => {
  knownInstance(id);
  const dir = layout(id, APP_ID).instance;
  const server = await packFiles(id);
  const target = await packs.packPath(dir, packKind(kind), String(file));
  if (server.has(`${packs.KINDS[kind].dir}/${path.basename(target)}`)) throw new Error('Ce pack vient du modpack : il reviendrait au prochain lancement');
  try {
    await shell.trashItem(target);
  } catch {
    throw new Error('Pack en cours d’utilisation : fermez le jeu, puis réessayez');
  }
  return packsView(id, kind);
});

ipcMain.handle('packs:folder', async (_e, id, kind) => {
  knownInstance(id);
  const dir = packs.packsDir(layout(id, APP_ID).instance, packKind(kind));
  await fsp.mkdir(dir, { recursive: true });
  return shell.openPath(dir);
});

/** Autres installations qui ont des packs de ce type : ce launcher, Minecraft, Modrinth, CurseForge, Prism. */
ipcMain.handle('packs:sources', async (_e, id, kind) => {
  knownInstance(id);
  return (await packs.sources(await packInstalls(id), packKind(kind))).map(({ key, label, count }) => ({ key, label, count }));
});

ipcMain.handle('packs:sourceList', async (_e, id, kind, key) => {
  knownInstance(id);
  const src = (await packInstalls(id)).find((s) => s.key === key);
  if (!src) throw new Error('Installation introuvable');
  const mine = new Set((await packs.list(layout(id, APP_ID).instance, packKind(kind))).map((p) => p.file));
  return (await packs.list(src.dir, kind)).map((p) => ({ file: p.file, name: p.name, size: p.size, folder: p.folder, have: mine.has(p.file) }));
});

/** L'interface ne designe qu'une installation de la liste et des packs qu'elle contient. */
ipcMain.handle('packs:import', async (_e, id, kind, key, files) => {
  knownInstance(id);
  packKind(kind);
  const src = (await packInstalls(id)).find((s) => s.key === key);
  if (!src) throw new Error('Installation introuvable');
  const wanted = new Set(Array.isArray(files) ? files.map(String) : []);
  const chosen = (await packs.list(src.dir, kind)).filter((p) => wanted.has(p.file)).map((p) => path.join(packs.packsDir(src.dir, kind), p.file));
  const r = await packs.add(layout(id, APP_ID).instance, kind, chosen, await packFiles(id));
  journal.write('jeu', `${kind} importes dans ${id} depuis ${src.label} : ${r.added.length}`);
  return { ...r, view: await packsView(id, kind) };
});

ipcMain.handle('mods:folder', async (_e, id) => {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
  const dir = mods.persoDir(layout(id, APP_ID).instance);
  await fsp.mkdir(dir, { recursive: true });
  return shell.openPath(dir);
});

/* ---------------------------------------------------------- vignettes */

/**
 * Logo d'instance reduit a la taille ou il s'affiche.
 *
 * Le hub sert les logos en grand (souvent 500 a 1000 px). Chromium les reduit
 * a 46 px sur une couche composee, sans mipmaps : le resultat est crenele,
 * comme un pixel art agrandi. On les reduit donc ici avec le reechantillonnage
 * de qualite d'Electron, une fois, et on garde le resultat sur disque : les
 * vignettes s'affichent aussi hors ligne.
 */
const THUMB_PX = 128;
const thumbCache = new Map();

async function thumbnail(url, { cacheOnly = false } = {}) {
  // Chemins locaux (mode developpement) : deja petits et toujours disponibles.
  if (!url || !/^https:\/\//.test(url)) return url;
  if (thumbCache.has(url)) return thumbCache.get(url);

  const file = path.join(rootDir(APP_ID), 'cache', 'thumbs', `${createHash('sha1').update(url).digest('hex')}.png`);
  let png = await fsp.readFile(file).catch(() => null);
  // Premier affichage : on ne fait attendre personne sur le reseau.
  if (!png && cacheOnly) return url;
  if (!png) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const image = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
      if (image.isEmpty()) throw new Error('image illisible');
      const { width, height } = image.getSize();
      const scale = THUMB_PX / Math.max(width, height);
      png = scale < 1
        ? image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' }).toPNG()
        : image.toPNG();
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, png);
    } catch {
      // Hub injoignable et rien en cache : l'adresse d'origine, le navigateur
      // fera au mieux.
      return url;
    }
  }
  const data = `data:image/png;base64,${png.toString('base64')}`;
  thumbCache.set(url, data);
  return data;
}

/* ------------------------------------------------------ icone et theme */

/**
 * Icone de la fenetre accordee au theme de la barre des taches : logo blanc
 * sur un Windows sombre, encre sur un Windows clair.
 *
 * C'est le theme « Windows » (barre des taches) qui compte, pas celui des
 * applications, que suit nativeTheme : on lit donc la valeur du registre.
 */
function taskbarIsLight() {
  if (process.platform !== 'win32') return !nativeTheme.shouldUseDarkColors;
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'SystemUsesLightTheme'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    return /0x1\b/.test(out);
  } catch {
    return true; // valeur par defaut de Windows
  }
}

function themedIcon() {
  const dir = app.isPackaged ? path.join(process.resourcesPath, 'icons') : path.join(__dirname, '..', '..', 'build', 'icons');
  return path.join(dir, taskbarIsLight() ? 'hubrp-light.ico' : 'hubrp-dark.ico');
}

/* -------------------------------------------------------------- fenetre */

async function createWindow() {
  // L'interface peut avoir ete mise a jour independamment du launcher. Verifiee
  // et chargee depuis le disque, jamais executee depuis le reseau.
  // Seule la racine compte ici : au premier lancement, aucune instance n'est
  // encore connue.
  const indexPath = await ensureUI({ root: rootDir(APP_ID) }, cfg, (m) => journal.write('ui', m));

  win = new BrowserWindow({
    // Icone de la fenetre et de la barre des taches, y compris en developpement
    // ou l'executable est celui d'Electron.
    icon: themedIcon(),
    width: 1180,
    height: 720,
    minWidth: 1000,
    minHeight: 640,
    frame: false,
    backgroundColor: '#0f1116',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Page isolee du systeme : le preload n'utilise que les modules permis en bac a sable.
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      devTools: !app.isPackaged,
    },
  });

  win.loadFile(indexPath);
  // Demarre avec Windows : reste dans la zone de notification, sans fenetre.
  const cache = process.argv.includes('--cache') && reglages().zone;
  win.once('ready-to-show', () => { if (!cache) win.show(); });
  majZone();
  // Plus de reference vers une fenetre detruite : tous les `win?.` la voient absente.
  win.on('closed', () => { win = null; });

  // Changement de theme pendant que le launcher est ouvert : l'icone suit.
  nativeTheme.on('updated', () => win?.setIcon(themedIcon()));

  // Fenetre sans cadre : c'est l'interface qui dessine le bouton agrandir, elle
  // doit donc savoir quand l'etat change par un autre chemin (double-clic sur
  // la zone de deplacement, raccourci Windows, F11).
  const sendState = () => {
    if (!win || win.isDestroyed()) return;
    toWin('window:state', { maximized: win.isMaximized(), fullScreen: win.isFullScreen() });
  };
  for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, sendState);

  // Aucune navigation hors de l'app : les liens partent dans le navigateur.
  win.webContents.setWindowOpenHandler(({ url }) => { ouvrirLien(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

// Meme identifiant que les raccourcis crees par l'installateur : Windows
// regroupe ainsi la fenetre avec le raccourci epingle, sous la bonne icone.
// Un lancement de developpement (electron.exe nu) prend un autre identifiant :
// sinon Windows rattache le raccourci epingle a electron.exe, nom et icone compris.
if (process.platform === 'win32') {
  app.setAppUserModelId(app.isPackaged ? 'fr.hubdurp.launcher' : 'fr.hubdurp.launcher.dev');
}

/*
 * Permissions web : l'interface n'a besoin que des notifications (et de l'ecriture
 * du presse-papiers pour le bouton « Copier » de la console). Camera, micro,
 * position, ecran, MIDI... sont refuses d'office, sans meme demander au joueur.
 */
const PERMISSIONS = new Set(['notifications', 'clipboard-sanitized-write']);
function brancherPermissions() {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, rappel) => rappel(PERMISSIONS.has(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => PERMISSIONS.has(permission));
}

/**
 * Menu Demarrer : le raccourci a pu disparaitre pendant une mise a jour, et le
 * joueur ne trouve plus le launcher. Repose seulement s'il manque, et seulement
 * par un launcher installe : une copie d'essai ne doit pas s'y inscrire.
 */
function retablirRaccourci() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const nom = path.basename(process.execPath, '.exe');
  if (!fs.existsSync(path.join(path.dirname(process.execPath), `Uninstall ${nom}.exe`))) return;
  const lien = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${nom}.lnk`);
  if (fs.existsSync(lien)) return;
  const ok = shell.writeShortcutLink(lien, 'create', { target: process.execPath, cwd: path.dirname(process.execPath), description: 'Launcher Minecraft Fabric du Hub du RP', icon: themedIcon(), iconIndex: 0, appUserModelId: 'fr.hubdurp.launcher' });
  journal.write('info', `raccourci du menu Demarrer absent : ${ok ? 'repose' : 'non repose'}`);
}

app.whenReady().then(async () => {
  if (!verrou) return;
  brancherPermissions();
  journal.open(path.join(rootDir(APP_ID), 'logs'));
  modrinth.setVersion(app.getVersion());
  journal.write('info', `launcher ${app.getVersion()}, ${os.type()} ${os.release()}, ${Math.round(os.totalmem() / 1024 ** 3)} Go`);
  try { retablirRaccourci(); } catch (err) { journal.write('info', `raccourci du menu Demarrer : ${err.message}`); }
  const fin = journal.temps('ouverture de la fenetre');
  await createWindow();
  fin();
  setupUpdates();
});

app.on('window-all-closed', () => app.quit());

/*
 * Etat des services du HUB, sonde toutes les 90 s : incident annonce par l'equipe,
 * ou HUB injoignable. Le launcher reste utilisable dans les deux cas.
 */
let etatHub = { joignable: true, incident: null };
async function sonderHub() {
  if (localMode()) return;
  let suivant;
  try {
    const r = await fetch(`${cfg.auth.hubUrl}/api/launcher/status`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const i = j.incident && typeof j.incident.titre === 'string' ? j.incident : null;
    suivant = { joignable: true, incident: i && { niveau: ['info', 'alerte', 'panne'].includes(i.niveau) ? i.niveau : 'info', titre: String(i.titre).slice(0, 80), texte: i.texte ? String(i.texte).slice(0, 240) : null } };
  } catch {
    suivant = { joignable: false, incident: etatHub.incident };
  }
  if (JSON.stringify(suivant) !== JSON.stringify(etatHub)) {
    etatHub = suivant;
    toWin('hub:status', etatHub);
  }
}
ipcMain.handle('hub:status', () => etatHub);
app.whenReady().then(() => { if (!verrou) return; sonderHub(); setInterval(sonderHub, 90 * 1000); });

/* ------------------------------------------------ zone de notification */

let zone = null;
let quitter = false;
function montrer(vue) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (vue) toWin('notif:open', vue);
}
function majZone() {
  const voulu = reglages().zone;
  if (!voulu) { zone?.destroy(); zone = null; return; }
  if (zone) return;
  zone = new Tray(themedIcon());
  zone.setToolTip('Launcher du HUB');
  zone.setContextMenu(Menu.buildFromTemplate([
    { label: 'Ouvrir', click: () => montrer() },
    { label: 'Amis', click: () => montrer({ vue: 'amis' }) },
    { label: 'Vérifier les mises à jour', click: () => { verifierMaj?.(); montrer({ vue: 'majs' }); } },
    { type: 'separator' },
    { label: 'Quitter', click: () => { quitter = true; app.quit(); } },
  ]));
  zone.on('click', () => montrer());
}
function majDemarrage() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  app.setLoginItemSettings({ openAtLogin: reglages().demarrage, args: ['--cache'] });
}
// Le statut Discord disparait avec le launcher, pas une minute plus tard.
app.on('before-quit', () => presence.dispose());

/* ------------------------------------------------------- statut Discord */

/**
 * Le profil Discord du joueur montre le serveur ou il joue (voir
 * core/discord.js). Chaque serveur peut avoir sa propre application Discord
 * (« Joue a Everglades ») ; a defaut, celle du launcher.
 */
const presence = discord.createPresence({ log: (m) => journal.write('discord', m) });
const presenceOn = () => store.get('discordPresence', true) !== false;
let presenceNow = null;
const OUVERT_DEPUIS = Date.now();

/**
 * Partie en cours : le serveur. Sinon, launcher ouvert et joueur connecte :
 * « Hub du RP - Launcher ». `showPresence(null)` revient au launcher.
 */
function showPresence(instance, phase, since) {
  presenceNow = instance && phase ? { instance, phase, since } : null;
  const appId = presenceNow?.instance.discordAppId || cfg.discordPresence?.appId;
  if (!presenceOn() || !appId || !loggedIn()) { presence.clear(); return; }
  const buttons = cfg.discordPresence?.buttons || [];
  presence.set(appId, presenceNow
    ? discord.activityFor(instance, { phase, since, buttons })
    : discord.launcherActivity({ since: OUVERT_DEPUIS, logo: cfg.discordPresence?.logo, buttons }));
}

ipcMain.handle('settings:discord', (_e, enabled) => {
  store.set('discordPresence', enabled === true);
  journal.write('discord', `statut ${enabled ? 'active' : 'desactive'}`);
  showPresence(presenceNow?.instance, presenceNow?.phase, presenceNow?.since);
  return presenceOn();
});

/* ------------------------------------------------------------ nouveautes */

/** 0.1.31 contre 0.1.30 : -1, 0 ou 1. */
function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/**
 * Nouveautes du launcher depuis la derniere version vue par ce joueur, pour la
 * petite fenetre d'apres mise a jour. Une premiere installation n'en montre
 * pas : tout est nouveau, la liste n'apprendrait rien.
 */
function launcherNotes() {
  const current = app.getVersion();
  const seen = store.get('versionVue');
  if (seen === current) return null;
  let list;
  if (!seen) list = loggedIn() ? NOUVEAUTES.filter((n) => n.version === current) : [];
  else list = NOUVEAUTES.filter((n) => cmpVersion(n.version, seen) > 0 && cmpVersion(n.version, current) <= 0);
  if (!list.length) { store.set('versionVue', current); return null; }
  return list.map((n) => ({ version: n.version, date: n.date, items: n.items }));
}

ipcMain.handle('whatsnew:seen', () => { store.set('versionVue', app.getVersion()); return true; });

/** Notes de version du modpack entre deux publications (exclue, incluse). */
function packNotes(instance, from, to) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || to <= from) return [];
  return (instance.changes || []).filter((c) => c.build > from && c.build <= to && c.note);
}

/** Publication installee : notee par le launcher, sinon lue dans la derniere copie du manifeste. */
async function installedBuild(id) {
  const known = store.get(`installedBuild.${id}`);
  if (Number.isInteger(known)) return known;
  const saved = await fsp.readFile(layout(id, APP_ID).manifest, 'utf8').then(JSON.parse, () => null);
  return Number.isInteger(saved?.build) ? saved.build : null;
}

/* ------------------------------------------------------- mises a jour */

/**
 * Mise a jour du launcher lui-meme, publiee sur hubdurp.fr/dl/launcher.
 *
 * Telechargee en arriere-plan des l'ouverture, puis proposee dans l'interface
 * plutot qu'installee en silence : un redemarrage impose en pleine partie
 * couperait le jeu. Si le joueur ne clique pas, elle s'installe a la
 * fermeture du launcher.
 *
 * L'etat est garde ici : la verification peut aboutir avant que l'interface
 * soit chargee, elle le relit alors a son demarrage.
 */
let updateState = { state: 'idle' };

/**
 * Nouveautes d'une version a venir, telles que publiees dans latest.yml
 * (releaseNotes, ecrit par tools/release.mjs) : une ligne par nouveaute.
 */
function releaseNotes(info) {
  const raw = info?.releaseNotes;
  const text = Array.isArray(raw) ? raw.map((x) => x?.note || '').join('\n') : String(raw || '');
  return text.replace(/<[^>]+>/g, '\n').split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 20);
}
// Une version publiee doit arriver dans la soiree, pas le lendemain.
const CHECK_EVERY = 30 * 60 * 1000;

function setUpdate(next) {
  updateState = next;
  journal.write('maj', JSON.stringify(next));
  toWin('update:state', updateState);
}

/*
 * Signature des mises a jour du launcher. L'installateur et latest.yml vivent sur
 * le meme serveur : son empreinte seule ne prouve rien si le serveur est pris.
 * Chaque installateur est donc signe hors serveur (cle Ed25519 gardee sur le PC
 * de publication) ; une mise a jour dont la signature ne colle pas n'est jamais installee.
 */
const CLE_MAJ = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAMl5mLLfLCd0nI/78iNVGqgXSK79u27QWJgJgrBfo+PQ=
-----END PUBLIC KEY-----`;
const FLUX_MAJ = 'https://hubdurp.fr/dl/launcher';
let majVerifiee = false;
// Installateur telecharge et verifie : la version suivante n'est plus un launcher Electron.
let majFichier = null;
async function verifierInstallateur(info) {
  const fichier = info?.downloadedFile;
  const nom = info?.files?.[0]?.url;
  if (!fichier || !nom || !/^[\w.-]+\.exe$/.test(nom)) throw new Error('installateur inconnu');
  const sig = await fetch(`${FLUX_MAJ}/${nom}.sig`, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (!sig.ok) throw new Error(`signature absente (HTTP ${sig.status})`);
  const signature = Buffer.from((await sig.text()).trim(), 'base64');
  const empreinte = createHash('sha512');
  for await (const morceau of require('node:fs').createReadStream(fichier)) empreinte.update(morceau);
  const message = Buffer.from(`hubrp-maj:${info.version}:${empreinte.digest('base64')}`);
  const cle = require('node:crypto').createPublicKey(CLE_MAJ);
  if (!require('node:crypto').verify(null, message, cle, signature)) throw new Error('signature invalide');
}

/**
 * Preferences gardees par la page (theme, favoris, tri, alertes) : la nouvelle
 * base les lit dans interface.json, son moteur ne voyant pas ce stockage.
 */
async function exporterInterface() {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  try {
    const lu = await win.webContents.executeJavaScript('JSON.stringify(Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith("hub"))))');
    const cles = JSON.parse(lu);
    if (!Object.keys(cles).length) return;
    const f = path.join(app.getPath('userData'), 'interface.json');
    await fsp.writeFile(`${f}.tmp`, JSON.stringify(cles));
    await fsp.rename(`${f}.tmp`, f);
  } catch (err) { journal.write('maj', `preferences de l'interface non copiees : ${err.message}`); }
}
// Aussi en cours de route : la mise a jour peut s'installer a la fermeture, sans repasser ici.
setInterval(exporterInterface, 60 * 1000).unref();

/**
 * Version pont : l'installateur publie est celui de la nouvelle base (NSIS). Il
 * s'installe en silence et relance le launcher (/R). Pas de /UPDATE : il ferait
 * sauter l'installation de WebView2, sans quoi le nouveau launcher ne s'ouvre pas.
 * --updated et --force-run sont les memes demandes pour un installateur Electron.
 */
async function installerEtQuitter() {
  await exporterInterface();
  quitter = true;
  if (!majFichier) { autoUpdater.quitAndInstall(true, true); return; }
  // Sinon electron-updater lance un second installateur a la fermeture.
  autoUpdater.autoInstallOnAppQuit = false;
  const p = require('node:child_process').spawn(majFichier, ['/S', '/NS', '/R', '--updated', '--force-run'], { detached: true, stdio: 'ignore' });
  p.unref();
  journal.write('maj', 'installateur lance, fermeture du launcher');
  setTimeout(() => app.quit(), 300);
}

function setupUpdates() {
  // En developpement, seulement sur demande : LAUNCHER_TEST_UPDATES=1 avec un
  // dev-app-update.yml a la racine, pour eprouver la chaine sans installer.
  const test = !app.isPackaged && process.env.LAUNCHER_TEST_UPDATES === '1';
  if (!app.isPackaged && !test) return;
  if (test) autoUpdater.forceDevUpdateConfig = true;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('update-available', (info) => {
    // Deja prete dans cette version : rien a retelecharger, on garde l'etat.
    if (updateState.state === 'ready' && updateState.version === info.version) return;
    // Le nouvel installateur remplace l'ancien sur le disque : la verification
    // de l'ancien ne vaut plus rien. Sans cela, une fermeture du launcher entre
    // la fin du telechargement et la fin de la verification installait un
    // fichier non verifie.
    majVerifiee = false;
    majPrete = null;
    autoUpdater.autoInstallOnAppQuit = false;
    setUpdate({ state: 'downloading', version: info.version, percent: 0, notes: releaseNotes(info) });
  });
  autoUpdater.on('download-progress', (p) => setUpdate({ ...updateState, state: 'downloading', percent: Math.floor(p.percent) }));
  autoUpdater.on('update-downloaded', async (info) => {
    try {
      await verifierInstallateur(info);
    } catch (err) {
      majVerifiee = false;
      autoUpdater.autoInstallOnAppQuit = false;
      journal.write('maj', `version ${info?.version} refusee : ${err.message}`);
      await fsp.rm(info?.downloadedFile || '', { force: true }).catch(() => {});
      setUpdate({ state: 'idle' });
      return;
    }
    majVerifiee = true;
    majFichier = info.downloadedFile;
    autoUpdater.autoInstallOnAppQuit = store.get('autoUpdate', true) !== false;
    journal.write('maj', `version ${info.version} verifiee`);
    setUpdate({ state: 'ready', version: info.version, notes: releaseNotes(info).length ? releaseNotes(info) : updateState.notes || [] });
  });
  // Serveur injoignable ou fichier absent : rien a montrer au joueur, le
  // launcher actuel reste parfaitement utilisable.
  autoUpdater.on('error', (err) => {
    journal.write('maj', `echec : ${err.message}`);
    if (updateState.state === 'downloading') setUpdate(majPrete || { state: 'idle' });
  });
  autoUpdater.on('update-downloaded', () => { if (majVerifiee) majPrete = updateState; });

  verifierMaj = () => {
    if (updateState.state === 'idle' || updateState.state === 'ready') autoUpdater.checkForUpdates().catch(() => {});
  };
  verifierMaj();
  planifierMajs();
}

// Un launcher reste souvent ouvert toute une soiree : on reverifie a la frequence choisie.
let verifierMaj = null;
let majPrete = null;
let minuterieMaj = null;
function planifierMajs() {
  clearInterval(minuterieMaj);
  if (!verifierMaj) return;
  const minutes = Math.max(5, Math.min(60, Number(store.get('updateEvery')) || CHECK_EVERY / 60000));
  minuterieMaj = setInterval(verifierMaj, minutes * 60 * 1000);
}

/* Reglages du launcher modifiables depuis l'interface, bornes ici et pas seulement dans la page. */
const reglages = () => ({
  concurrency: Math.max(1, Math.min(16, Number(store.get('concurrency')) || 10)),
  speedLimit: Math.max(0, Math.min(100, Number(store.get('speedLimit')) || 0)),
  updateEvery: Math.max(5, Math.min(60, Number(store.get('updateEvery')) || CHECK_EVERY / 60000)),
  autoUpdate: store.get('autoUpdate', true) !== false,
  zone: store.get('zone') === true,
  demarrage: store.get('demarrage') === true,
  dataDir: process.env.LAUNCHER_DATA_DIR || rootDir(APP_ID),
  dataDirDefaut: !process.env.LAUNCHER_DATA_DIR,
});
net.setSpeedLimit(reglages().speedLimit * 1024 * 1024);

ipcMain.handle('settings:get', () => reglages());

/* Reglages du jeu : communs a tous les serveurs, appliques a chaque lancement. */
const reglagesJeu = () => {
  const j = store.get('jeu') || {};
  return {
    renderDistance: Number.isFinite(j.renderDistance) ? j.renderDistance : 12,
    simulationDistance: Number.isFinite(j.simulationDistance) ? j.simulationDistance : 8,
    maxFps: Number.isFinite(j.maxFps) ? j.maxFps : 260,
    fullscreen: j.fullscreen === true,
    width: Number.isInteger(j.width) ? j.width : 0,
    height: Number.isInteger(j.height) ? j.height : 0,
    gc: j.gc === 'zgc' ? 'zgc' : 'g1',
    surLancement: j.surLancement === 'garder' ? 'garder' : 'reduire',
    preset: ['leger', 'equilibre', 'eleve', 'perso'].includes(j.preset) ? j.preset : 'equilibre',
  };
};
ipcMain.handle('game:settings', () => reglagesJeu());

/* Place d'un serveur installe sur le disque, pour sa carte. Gardee dix minutes. */
const poidsDisque = new Map();
async function tailleDossier(dir) {
  let total = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await tailleDossier(p);
    else if (e.isFile()) total += (await fsp.stat(p).catch(() => null))?.size || 0;
  }
  return total;
}
ipcMain.handle('instance:disk', async (_e, id) => {
  // Un identifiant libre comme « ../../.. » faisait parcourir tout le disque.
  knownInstance(id);
  const deja = poidsDisque.get(id);
  if (deja && Date.now() - deja.at < 10 * 60 * 1000) return deja.bytes;
  const bytes = await tailleDossier(layout(id, APP_ID).instance);
  poidsDisque.set(id, { bytes, at: Date.now() });
  return bytes;
});
/*
 * Desinstaller un serveur. `garder` : mondes, captures et schemas restent dans le
 * dossier, tout le reste part ; le serveur se reinstalle par-dessus plus tard.
 */
const A_GARDER = ['saves', 'screenshots', 'schematics', 'journeymap', 'xaero', 'XaeroWaypoints', 'XaeroWorldMap'];
ipcMain.handle('instance:uninstall', async (_e, id, { garder = true } = {}) => {
  const instance = instances().find((i) => i.id === id);
  if (!instance) return { ok: false };
  if (activity?.id === id || running) return { ok: false, erreur: 'Fermez le jeu avant de désinstaller' };
  // Effacer les mondes ne doit jamais dependre de la seule page : une page
  // detournee pouvait tout supprimer sans un clic. Confirmation native, et les
  // mondes, captures et schemas partent dans la corbeille de Windows.
  if (!garder) {
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Désinstaller',
      message: `Supprimer ${instance.name || id} avec ses mondes et ses captures ?`,
      detail: 'Les mondes, captures et schémas partent dans la corbeille.',
      buttons: ['Supprimer', 'Annuler'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (r.response !== 0) return { ok: false, annule: true };
  }
  const dir = layout(id, APP_ID).instance;
  const entrees = await fsp.readdir(dir).catch(() => []);
  for (const nom of entrees) {
    if (A_GARDER.includes(nom)) {
      if (garder) continue;
      // Corbeille indisponible (disque reseau, corbeille desactivee) : on garde plutot que d'effacer.
      try { await shell.trashItem(path.join(dir, nom)); } catch { return { ok: false, erreur: `Impossible de mettre ${nom} à la corbeille` }; }
      continue;
    }
    await fsp.rm(path.join(dir, nom), { recursive: true, force: true });
  }
  if (!garder) await fsp.rm(dir, { recursive: true, force: true });
  await fsp.rm(layout(id, APP_ID).archive, { force: true });
  store.delete(`installed.${id}`);
  store.delete(`installedBuild.${id}`);
  poidsDisque.delete(id);
  journal.write('jeu', `${id} desinstalle${garder ? ', mondes et captures gardes' : ''}`);
  return { ok: true };
});

/*
 * Reinitialiser l'affichage : reglages video prudents et shaders coupes, apres un
 * plantage du pilote ou d'un shader. options.txt est sauvegarde a cote.
 */
ipcMain.handle('game:resetVideo', async (_e, id) => {
  // Sans ce controle, la page faisait reecrire un options.txt hors des instances.
  knownInstance(id);
  const dir = layout(id, APP_ID).instance;
  const fichier = path.join(dir, 'options.txt');
  const texte = await fsp.readFile(fichier, 'utf8').catch(() => null);
  if (texte !== null) {
    await fsp.copyFile(fichier, `${fichier}.avant-reinit`).catch(() => {});
    const prudents = { renderDistance: '8', simulationDistance: '6', maxFps: '120', enableVsync: 'true', fullscreen: 'false', mipmapLevels: '2', biomeBlendRadius: '1', entityDistanceScaling: '0.75', graphicsMode: '0', renderClouds: '"fast"' };
    const lignes = texte.split(/\r?\n/).map((l) => {
      const i = l.indexOf(':');
      const k = i > 0 ? l.slice(0, i) : '';
      return k in prudents ? `${k}:${prudents[k]}` : l;
    });
    await fsp.writeFile(fichier, lignes.join('\n'));
  }
  const iris = path.join(dir, 'config', 'iris.properties');
  const ir = await fsp.readFile(iris, 'utf8').catch(() => null);
  if (ir !== null) {
    await fsp.copyFile(iris, `${iris}.avant-reinit`).catch(() => {});
    await fsp.writeFile(iris, /^enableShaders=/m.test(ir) ? ir.replace(/^enableShaders=.*$/m, 'enableShaders=false') : `${ir.trimEnd()}\nenableShaders=false\n`);
  }
  // Les reglages du launcher sont reecrits a chaque lancement : ils suivent.
  store.set('jeu', { ...(store.get('jeu') || {}), renderDistance: 8, simulationDistance: 6, maxFps: 120, fullscreen: false, preset: 'leger' });
  journal.write('jeu', `affichage de ${id} reinitialise`);
  return reglagesJeu();
});

/*
 * Deplacer les donnees de jeu (serveurs, Java, bibliotheques) vers un autre dossier.
 * Meme disque : un renommage. Sinon une copie, puis l'ancien dossier est supprime.
 */
// Dernier dossier choisi dans le dialogue natif : seul chemin que `data:move`
// accepte. Une page detournee ne peut donc pas faire deplacer (et vider) les
// donnees vers un dossier qu'elle aurait choisi elle-meme.
let dossierChoisi = null;
ipcMain.handle('data:choose', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Dossier des données du jeu', properties: ['openDirectory', 'createDirectory'] });
  dossierChoisi = r.canceled ? null : r.filePaths[0];
  return dossierChoisi;
});
ipcMain.handle('data:move', async (_e, cible) => {
  if (cible !== 'defaut' && (!dossierChoisi || typeof cible !== 'string' || path.resolve(cible) !== path.resolve(dossierChoisi))) {
    return { ok: false, erreur: 'Choisissez le dossier avec le bouton Parcourir' };
  }
  if (running || activity) return { ok: false, erreur: 'Fermez le jeu et attendez la fin des téléchargements' };
  // Un choix ne sert qu'une fois.
  if (cible !== 'defaut') dossierChoisi = null;
  const actuel = path.resolve(rootDir(APP_ID));
  let vers = cible === 'defaut' ? path.join(process.env.APPDATA || app.getPath('appData'), APP_ID) : path.resolve(String(cible || ''));
  if (cible !== 'defaut' && path.basename(vers) !== APP_ID) vers = path.join(vers, APP_ID);
  // Java refuse les chemins avec « ! » dans le classpath ; un dossier dans l'autre se copierait sans fin.
  if (vers.includes('!')) return { ok: false, erreur: 'Le chemin ne doit pas contenir de point d’exclamation' };
  const dedans = (a, b) => { const r = path.relative(a, b); return Boolean(r) && !r.startsWith('..') && !path.isAbsolute(r); };
  if (vers === actuel) return { ok: true, dir: vers };
  if (dedans(actuel, vers) || dedans(vers, actuel)) return { ok: false, erreur: 'Choisissez un dossier hors du dossier actuel' };
  if (fs.existsSync(vers) && (await fsp.readdir(vers)).length) return { ok: false, erreur: 'Ce dossier n’est pas vide' };
  journal.write('info', `deplacement des donnees vers ${vers}`);
  toWin('data:move', { etat: 'encours' });
  try {
    await fsp.mkdir(path.dirname(vers), { recursive: true });
    await fsp.rm(vers, { recursive: true, force: true });
    try {
      await fsp.rename(actuel, vers);
    } catch {
      await fsp.cp(actuel, vers, { recursive: true, errorOnExist: false, force: true });
      await fsp.rm(actuel, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    toWin('data:move', { etat: 'fini' });
    return { ok: false, erreur: err.message };
  }
  const defaut = cible === 'defaut';
  if (defaut) { store.delete('dataDir'); delete process.env.LAUNCHER_DATA_DIR; } else { store.set('dataDir', vers); process.env.LAUNCHER_DATA_DIR = vers; }
  journal.open(path.join(rootDir(APP_ID), 'logs'));
  poidsDisque.clear();
  toWin('data:move', { etat: 'fini' });
  return { ok: true, dir: rootDir(APP_ID) };
});

ipcMain.handle('install:pause', (_e, v) => { net.setPaused(v); journal.write('jeu', v ? 'telechargements en pause' : 'telechargements repris'); return Boolean(v); });
ipcMain.handle('install:cancel', () => { net.cancelDownloads(); return true; });
ipcMain.handle('game:settings:set', (_e, patch = {}) => {
  const garde = {};
  for (const k of ['renderDistance', 'simulationDistance', 'maxFps']) if (Number.isFinite(Number(patch[k]))) garde[k] = Number(patch[k]);
  if ('fullscreen' in patch) garde.fullscreen = Boolean(patch.fullscreen);
  // 0 : taille du jeu par defaut. Sinon bornee a des tailles d'ecran plausibles.
  for (const k of ['width', 'height']) {
    if (!(k in patch)) continue;
    const v = Math.round(Number(patch[k]) || 0);
    garde[k] = v === 0 ? 0 : Math.max(k === 'width' ? 640 : 480, Math.min(k === 'width' ? 7680 : 4320, v));
  }
  if (patch.gc === 'g1' || patch.gc === 'zgc') garde.gc = patch.gc;
  if (patch.surLancement === 'reduire' || patch.surLancement === 'garder') garde.surLancement = patch.surLancement;
  if (['leger', 'equilibre', 'eleve', 'perso'].includes(patch.preset)) garde.preset = patch.preset;
  store.set('jeu', { ...(store.get('jeu') || {}), ...garde });
  return reglagesJeu();
});

/*
 * Console du jeu en direct : les lignes sont regroupees toutes les demi-secondes,
 * le jeu en ecrit parfois des centaines d'un coup. Les jetons sont masques avant
 * de quitter le processus principal.
 */
let consoleTampon = '';
let consoleMinuterie = null;
function consoleJeu(text) {
  consoleTampon += text;
  if (consoleMinuterie) return;
  consoleMinuterie = setTimeout(() => {
    const lot = redact(consoleTampon);
    consoleTampon = '';
    consoleMinuterie = null;
    win?.webContents.send('game:event', { type: 'console', text: lot.slice(-20000) });
  }, 500);
}
ipcMain.handle('settings:set', (_e, patch = {}) => {
  for (const k of ['concurrency', 'speedLimit', 'updateEvery']) if (k in patch) store.set(k, Number(patch[k]) || 0);
  if ('autoUpdate' in patch) store.set('autoUpdate', Boolean(patch.autoUpdate));
  if ('zone' in patch) store.set('zone', Boolean(patch.zone));
  if ('demarrage' in patch) store.set('demarrage', Boolean(patch.demarrage));
  // Demarrer avec Windows sans zone de notification ouvrirait la fenetre a chaque session.
  if (patch.demarrage === true) store.set('zone', true);
  majZone();
  majDemarrage();
  const r = reglages();
  net.setSpeedLimit(r.speedLimit * 1024 * 1024);
  autoUpdater.autoInstallOnAppQuit = r.autoUpdate && majVerifiee;
  planifierMajs();
  return r;
});

/* Materiel : de quoi conseiller la memoire et l'edition. Rien ne quitte le PC. */
ipcMain.handle('system:hardware', async () => {
  const cpus = os.cpus();
  let gpu = '';
  try {
    const info = await app.getGPUInfo('complete');
    gpu = info?.auxAttributes?.glRenderer || info?.gpuDevice?.find((g) => g.active)?.deviceString || '';
    // « ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU Direct3D11 ...) » : on garde le nom de la carte.
    const m = /ANGLE \([^,]+,\s*([^,(]+?)(?:\s*\(0x[0-9A-Fa-f]+\))?\s*(?:Direct3D|OpenGL|Vulkan|,|\))/.exec(gpu);
    if (m) gpu = m[1].trim();
  } catch { /* carte graphique inconnue : on le dira */ }
  let freeGb = null;
  try {
    const st = await fsp.statfs(rootDir(APP_ID));
    freeGb = Math.round((st.bavail * st.bsize) / 1024 ** 3);
  } catch { /* disque illisible */ }
  return {
    cpu: (cpus[0]?.model || 'Processeur inconnu').replace(/\s+/g, ' ').trim(),
    threads: cpus.length,
    ramGb: Math.round(os.totalmem() / 1024 ** 3),
    gpu: gpu || 'Carte graphique inconnue',
    integrated: /intel|uhd|iris|radeon\(tm\) graphics|vega \d|adreno|780m|680m|880m/i.test(gpu),
    freeGb,
  };
});

ipcMain.handle('update:get', () => updateState);

/** Verification a la demande, depuis les parametres. */
ipcMain.handle('update:check', async () => {
  if (!app.isPackaged) return { state: 'dev' };
  if (updateState.state === 'downloading') return updateState;
  const result = await autoUpdater.checkForUpdates().catch(() => null);
  if (updateState.state === 'ready') return updateState;
  if (!result?.isUpdateAvailable) return { state: 'latest' };
  return updateState;
});

ipcMain.handle('update:install', () => {
  if (updateState.state !== 'ready' || !majVerifiee) return false;
  // Le jeu tourne dans un processus a part, mais le redemarrage le laisserait
  // orphelin de son launcher : on attend qu'il soit ferme.
  if (running) throw new Error('Fermez le jeu avant de redémarrer le launcher');
  // Installation silencieuse puis relance : le joueur ne voit qu'un redemarrage.
  setImmediate(installerEtQuitter);
  return true;
});

/* --------------------------------------------------------------- jetons */

/**
 * Comptes enregistres.
 *
 * Le launcher en garde plusieurs : celui du hub pour nos serveurs, et
 * eventuellement des comptes Microsoft pour jouer ailleurs. Seul l'actif sert
 * au lancement.
 *
 * Les jetons sont chiffres par l'OS (DPAPI sur Windows, Keychain sur macOS) et
 * ne sont jamais ecrits en clair, meme dans un fichier de configuration que
 * l'utilisateur pourrait partager par megarde.
 */
// Sans chiffrement de l'OS (Linux sans trousseau, profil Windows corrompu), le
// jeton ne reste qu'en memoire : le disque ne garde qu'une cle tiree au hasard,
// qui ne vaut plus rien a la prochaine ouverture. Le joueur se reconnecte alors
// a chaque lancement, plutot que de laisser un jeton en clair dans config.json.
/*
 * Champs visuels d'une instance, ecrits dans le panneau du HUB puis poses par
 * l'interface dans des styles (url("..."), degrades). Un guillemet ou une
 * parenthese y fermait la valeur CSS : on n'accepte que des formes connues.
 */
const IMAGE_SURE = /^(?:https:\/\/[\w.-]+(?::\d+)?\/[\w\-./%~+=?&:@!,]*|img\/[\w.-]+|data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+)$/;
const imageSure = (v) => (typeof v === 'string' && v.length < 300000 && IMAGE_SURE.test(v) ? v : null);
const couleurSure = (v) => (typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v) ? v : undefined);
const degradeSur = (v) => (Array.isArray(v) && v.length === 2 && v.every((c) => couleurSure(c)) ? v : undefined);

const jetonsVolatils = new Map();

function encrypt(value) {
  if (!value) return null;
  if (!safeStorage.isEncryptionAvailable()) {
    const cle = randomUUID();
    jetonsVolatils.set(cle, value);
    return { volatil: cle };
  }
  return { enc: safeStorage.encryptString(value).toString('base64') };
}

function decrypt(stored) {
  if (!stored) return null;
  if (stored.volatil) return jetonsVolatils.get(stored.volatil) || null;
  // Ancien jeton en clair (versions precedentes) : ignore, il faut se reconnecter.
  if (stored.plain || !stored.enc) return null;
  try { return safeStorage.decryptString(Buffer.from(stored.enc, 'base64')); } catch { return null; }
}

const readAccounts = () => store.get('accounts', []);

function saveAccount(account) {
  const accounts = readAccounts().filter((a) => a.uuid !== account.uuid);
  accounts.push({
    uuid: account.uuid,
    username: account.username,
    type: account.type,
    secret: encrypt(account.accessToken),
    refresh: encrypt(account.refresh),
    xuid: account.xuid ?? null,
    expiresAt: account.expiresAt ?? null,
    addedAt: Date.now(),
  });
  store.set('accounts', accounts);
  store.set('activeAccount', account.uuid);
}

/**
 * Rend un compte pret a servir, en le renouvelant si besoin.
 *
 * Compte du hub : le serveur d'authentification delivre un jeton neuf.
 * Compte Microsoft : son jeton Minecraft ne vit que 24 heures, on le
 * renouvelle dix minutes avant l'echeance plutot que de laisser une partie
 * echouer au lancement.
 */
async function ready(stored) {
  if (!stored) return null;

  if (stored.type === 'mojang') {
    const fresh = await auth.refresh(cfg.auth.baseUrl, decrypt(stored.secret), clientToken());
    if (fresh) saveAccount(fresh);
    return fresh;
  }

  const current = { ...stored, accessToken: decrypt(stored.secret), refresh: decrypt(stored.refresh) };
  if (stored.type !== 'msa') return current;

  const soon = !stored.expiresAt || stored.expiresAt - Date.now() < 10 * 60 * 1000;
  if (!soon) return current;
  if (!cfg.auth.clientId || !current.refresh) {
    journal.write('comptes', `jeton de renouvellement illisible pour ${stored.username} : reconnexion necessaire`);
    throw new Error('Session Microsoft expirée : reconnectez ce compte');
  }

  const fresh = await auth.refreshMicrosoft(cfg.auth.clientId, current.refresh);
  saveAccount(fresh);
  return fresh;
}

/**
 * Pour le moment, on ne joue qu'avec des comptes Microsoft : toute instance est
 * premium, quoi qu'elle declare. Le mode `hub` (session de jeu delivree par
 * notre serveur d'authentification) reste dans le code, ferme par
 * `auth.premiumOnly`, pour pouvoir le rouvrir plus tard.
 */
const premiumOnly = () => cfg.auth.premiumOnly !== false;
const modeOf = (instance) => (premiumOnly() || instance?.account === 'microsoft' ? 'microsoft' : 'hub');
const TYPE_FOR = { hub: 'mojang', microsoft: 'msa' };

/** Comptes de jeu proposes au joueur : Microsoft, et le fictif en developpement. */
const gameAccounts = () => readAccounts().filter((a) => a.type === 'msa' || a.type === 'offline' || (!premiumOnly() && a.type === 'mojang'));

/**
 * Anciennes sessions de jeu du HUB (« comptes crack ») : retirees une fois, et
 * revoquees aupres du serveur d'authentification. Le compte du HUB n'y perd
 * rien : il vit dans le profil.
 */
async function purgeHubGameAccounts() {
  if (!premiumOnly()) return;
  const old = readAccounts().filter((a) => a.type === 'mojang');
  if (!old.length) return;
  for (const a of old) await auth.logout(cfg.auth.baseUrl, decrypt(a.secret)).catch(() => {});
  const rest = readAccounts().filter((a) => a.type !== 'mojang');
  store.set('accounts', rest);
  if (!rest.some((a) => a.uuid === store.get('activeAccount'))) store.set('activeAccount', rest[0]?.uuid ?? null);
  journal.write('comptes', `${old.length} ancienne(s) session(s) de jeu du HUB retiree(s)`);
}

/**
 * Le compte qui jouera cette instance : l'actif s'il convient, sinon le
 * dernier utilise de ce type, sinon le premier de ce type. Le joueur qui a les
 * deux sortes de comptes n'a ainsi jamais a basculer a la main.
 */
function storedFor(instance) {
  const accounts = readAccounts();
  // En developpement, le compte fictif sert partout.
  if (cfg.auth.mode === 'offline') return accounts.find((a) => a.type === 'offline') || null;

  const wanted = TYPE_FOR[modeOf(instance)];
  const active = accounts.find((a) => a.uuid === store.get('activeAccount'));
  if (active?.type === wanted) return active;

  const last = store.get(`lastAccount.${wanted}`);
  return accounts.find((a) => a.uuid === last && a.type === wanted)
    || accounts.find((a) => a.type === wanted)
    || null;
}

const publicAccount = (a) => (a ? { uuid: a.uuid, username: a.username, type: a.type } : null);

/** Le compte de jeu actif, ou le premier enregistre si la selection a disparu. */
function activeStored() {
  const accounts = gameAccounts();
  return accounts.find((a) => a.uuid === store.get('activeAccount')) || accounts[0] || null;
}

/**
 * clientToken identifie cette installation. Il est tire une fois puis conserve :
 * le serveur s'en sert pour distinguer un renouvellement legitime d'un jeton
 * recopie sur une autre machine.
 */
function clientToken() {
  let token = store.get('clientToken');
  if (!token) {
    token = randomUUID().replace(/-/g, '');
    store.set('clientToken', token);
  }
  return token;
}

/* ------------------------------------------------------------------ ipc */

/**
 * `fast` : ce que le launcher sait deja, sans un seul appel reseau. L'interface
 * s'affiche tout de suite avec la derniere liste connue, puis redemande l'etat
 * complet. Sans cela, l'ouverture attendait le HUB et Microsoft devant un ecran
 * de connexion vide.
 */
/**
 * Fiche du site reliee a l'instance : le lien ne mene qu'au HUB, les images ne
 * sont que du https. Le reste de ce que le HUB envoie est ignore.
 */
function siteDe(i) {
  const s = i.site;
  if (!s || typeof s !== 'object') return null;
  let url = null;
  try {
    const u = new URL(String(s.url));
    if (u.origin === new URL(cfg.auth.hubUrl).origin) url = u.href;
  } catch { /* lien absent ou invalide */ }
  const gallery = (Array.isArray(s.gallery) ? s.gallery : [])
    .filter((g) => typeof g === 'string' && /^https:\/\/[^\s"'()\\]+$/.test(g))
    .slice(0, 12);
  return { url, gallery };
}

ipcMain.handle('app:state', async (_e, { fast = false } = {}) => {
  let instancesSource;
  if (fast && !localMode()) {
    instancesSource = 'pending';
  } else {
    await purgeHubGameAccounts();
    const fin = journal.temps('liste des instances');
    instancesSource = await syncInstances();
    fin(`${instances().length} instance(s), source ${instancesSource}`);
  }
  const stored = activeStored();
  if (stored && !account && instancesSource !== 'pending') {
    // Renouvellement silencieux : un jeton vivant ne redemande rien au joueur.
    // Un echec laisse simplement le compte deconnecte, sans bloquer l'ecran.
    account = await ready(stored).catch(() => null);
  }

  // Hors partie, le statut Discord montre le launcher (connexion ou deconnexion changent la donne).
  if (!running) showPresence(null);

  return {
    version: app.getVersion(),
    instances: await Promise.all(instances().map(async (i) => ({
      id: i.id,
      name: i.name,
      tagline: i.tagline,
      summary: i.summary,
      accent: couleurSure(i.accent),
      description: i.description,
      private: Boolean(i.private),
      minecraft: i.minecraft,
      loader: i.loader,
      server: i.server,
      ram: ramPour(i),
      background: imageSure(i.background),
      gradient: degradeSur(i.gradient),
      logo: imageSure(await thumbnail(imageSure(i.logo), { cacheOnly: instancesSource === 'pending' })),
      titleImage: imageSure(i.titleImage),
      site: siteDe(i),
      status: i.status,
      news: i.news,
      mode: modeOf(i),
      player: publicAccount(storedFor(i)),
      // Le dossier d'etat du modpack vaut preuve aussi : les installations
      // faites avant que le launcher ne le note sont reconnues.
      installed: Boolean(store.get(`installed.${i.id}`))
        || await fsp.access(path.join(layout(i.id, APP_ID).instance, '.launcher-state.json')).then(() => true, () => false),
      playtime: store.get(`playtime.${i.id}`) || 0,
      stats: store.get(`stats.${i.id}`) || null,
      build: i.build ?? null,
      installedBuild: await installedBuild(i.id),
      changes: Array.isArray(i.changes) ? i.changes.slice(0, 10) : [],
      playing: i.playing ?? null,
      lastPlayed: store.get(`lastPlayed.${i.id}`) || 0,
    }))),
    selected: currentId(),
    instancesSource,
    // Un compte du hub appaire avant l'arrivee du jeton d'API n'en a pas : il
    // faut le reconnecter une fois pour charger ses instances.
    hubLinked: localMode() || Boolean(hubToken()),
    ram: store.get('ram', cfg.ram),
    discordPresence: presenceOn(),
    whatsNew: launcherNotes(),
    social: cfg.social || [],
    hubSite: cfg.auth.hubUrl,
    // Memoire du PC, pour borner le reglage de RAM a ce que la machine a.
    totalRamGb: Math.round(os.totalmem() / 1024 ** 3),
    update: updateState,
    hubDiscord: cfg.discord,
    news: cfg.news || [],
    authMode: cfg.auth.mode,
    loggedIn: loggedIn(),
    profile: localMode()
      ? { username: readAccounts().find((a) => a.type === 'offline')?.username || 'Joueur', avatar: null }
      : hubProfile(),
    // Sans application Microsoft configuree, inutile de proposer ce qui echouera.
    microsoftEnabled: Boolean(cfg.auth.clientId),
    // Compte de jeu actif tel qu'enregistre, comme pour chaque serveur : la
    // capsule ne doit pas dependre d'un renouvellement de jeton reussi.
    account: publicAccount(activeStored()),
    accounts: gameAccounts().map((a) => ({
      needsLogin: a.type === 'msa' && !decrypt(a.refresh),
      uuid: a.uuid,
      username: a.username,
      type: a.type,
      active: a.uuid === store.get('activeAccount'),
    })),
  };
});

/**
 * Fil d'actualites. Le dernier fil recu est garde : hub injoignable, le joueur
 * relit ce qu'il avait, marque comme tel.
 */
ipcMain.handle('news:list', async () => {
  if (localMode()) return { items: cfg.news || [], source: 'local' };
  const token = hubToken();
  if (!token) return { items: [], source: 'none' };
  try {
    const items = await hub.fetchNews(cfg.auth.hubUrl, token);
    store.set('newsCache', items);
    return { items, source: 'hub' };
  } catch {
    const cached = store.get('newsCache');
    return { items: cached || [], source: cached ? 'cache' : 'none' };
  }
});

/**
 * Joueurs en jeu selon le HUB, pour les serveurs sans adresse a interroger.
 * Relus seuls, sans recharger tout l'etat ; un echec rend une table vide.
 */
ipcMain.handle('instances:playing', async () => {
  const token = hubToken();
  if (localMode() || !token) return {};
  try {
    const list = await hub.fetchInstances(cfg.auth.hubUrl, token);
    return Object.fromEntries(list.map((i) => [i.id, typeof i.playing === 'number' ? i.playing : null]));
  } catch {
    return {};
  }
});

ipcMain.handle('instance:select', (_e, id) => {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
  store.set('instance', id);
  return id;
});

/**
 * Poids d'une premiere installation, pour le bouton « Installer ». Garde par
 * publication : la page d'un serveur se rouvre souvent. `null` si l'on ne sait pas.
 */
const sizes = new Map();
ipcMain.handle('instance:size', async (_e, id) => {
  const instance = instances().find((i) => i.id === id);
  if (!instance) return null;
  const key = `${id}:${instance.build ?? ''}`;
  if (!sizes.has(key)) {
    sizes.set(key, estimate(resolveInstance(id)).catch((err) => {
      journal.write('info', `taille de ${id} inconnue : ${err.message}`);
      sizes.delete(key);
      return null;
    }));
  }
  return sizes.get(key);
});

/** Autres installations de Minecraft dont on peut reprendre les touches et les options. */
const optionSources = (id) => options.sources(
  instances().filter((i) => i.id !== id).map((i) => ({ id: i.id, name: i.name, dir: layout(i.id, APP_ID).instance })),
);

ipcMain.handle('options:sources', async (_e, id) => {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
  return (await optionSources(id)).map(({ key, label, mtime }) => ({ key, label, mtime }));
});

/** L'interface ne designe qu'une source de la liste, jamais un chemin. */
ipcMain.handle('options:import', async (_e, id, key) => {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
  if (activity?.id === id) throw new Error('Fermez le jeu avant d\u2019importer vos options');
  const source = (await optionSources(id)).find((s) => s.key === key);
  if (!source) throw new Error('Cette installation est introuvable');
  const count = await options.importInto(source.file, path.join(layout(id, APP_ID).instance, 'options.txt'));
  journal.write('jeu', `options de ${id} : ${count} reglage(s) repris de « ${source.label} »`);
  return { count, label: source.label };
});

/** Etat du serveur, tel que le voit la liste des serveurs du jeu. */
ipcMain.handle('instance:status', async (_e, id) => {
  const instance = instances().find((i) => i.id === id);
  if (!instance?.server?.host) return null;
  return ping(instance.server.host, instance.server.port || 25565);
});

ipcMain.handle('auth:login', async (_e, { email, password }) => {
  if (cfg.auth.mode === 'offline') {
    // Refuse dans un build package : un mode de developpement qui survit a la
    // distribution finit toujours par etre pris pour une vraie connexion.
    if (app.isPackaged) throw new Error("Ce launcher est configure en mode developpement et ne peut pas se connecter");
    const dev = cfg.auth.dev || {};
    // Identifiants de developpement a poser soi-meme dans pack.json (auth.dev) : aucun n'est livre.
    if (!dev.email || !dev.password || email !== dev.email || password !== dev.password) throw new Error('Identifiants incorrects');
    account = auth.loginOffline(dev.username || 'Joueur');
    saveAccount(account);
    return { username: account.username, uuid: account.uuid, offline: true };
  }

  account = await auth.login(cfg.auth.baseUrl, email, password, clientToken());
  saveAccount(account);
  return { username: account.username, uuid: account.uuid };
});

ipcMain.handle('auth:register', (_e, form) => auth.register(cfg.auth.baseUrl, form));

/**
 * Connexion par le hub : Discord dans le navigateur du systeme, puis echange du
 * jeton signe contre une session de jeu. Aucun mot de passe ne traverse le
 * launcher, et le secret de l'application Discord reste sur le site.
 */
let pending = null;

ipcMain.handle('auth:hub', async (_e, { fallback } = {}) => {
  pending?.cancel();

  const send = (payload) => toWin('auth:pairing', payload);

  if (!fallback) {
    try {
      pending = await pair.startLoopback(cfg.auth.hubUrl);
      ouvrirLien(pending.url);
      send({ mode: 'loopback' });
    } catch (err) {
      // Ecoute locale refusee (pare-feu, antivirus) : on bascule sans rien dire
      // au joueur, il verra simplement un code a saisir.
      pending = null;
    }
  }

  if (!pending) {
    pending = await pair.startCode(cfg.auth.hubUrl, clientToken());
    send({ mode: 'code', code: pending.code, url: pending.verificationUrl });
    ouvrirLien(pending.verificationUrl);
  }

  const { hubToken: apiToken } = await pending.waitForToken();
  pending = null;
  if (!apiToken) throw new Error('Le HUB n\u2019a pas renvoyé de session : réessayez');

  // Un seul jeton d'API par launcher : le precedent est revoque.
  const previous = hubToken();
  if (previous && previous !== apiToken) await hub.revoke(cfg.auth.hubUrl, previous);
  store.set('hubToken', encrypt(apiToken));
  const profile = await hub.fetchProfile(cfg.auth.hubUrl, apiToken);
  store.set('hubProfile', profile);
  journal.write('comptes', `profil du HUB relie : ${profile.username}`);
  await syncInstances();
  return profile;
});

ipcMain.handle('auth:cancelPairing', () => { pending?.cancel(); pending = null; });

/**
 * Ajoute un compte Microsoft, par code d'appareil : le mot de passe reste chez
 * Microsoft, le launcher ne voit qu'un jeton.
 *
 * C'est lui qui debloque les instances premium, dont le serveur verifie aupres
 * de Mojang que le joueur possede le jeu.
 */
let microsoftPending = null;

ipcMain.handle('auth:microsoft', async () => {
  if (!cfg.auth.clientId) {
    throw new Error("Aucune application Microsoft n'est configuree (auth.clientId)");
  }

  microsoftPending?.abort();
  microsoftPending = new AbortController();
  const { signal } = microsoftPending;

  const code = await auth.startDeviceCode(cfg.auth.clientId);
  toWin('auth:code', { code: code.user_code, url: code.verification_uri });
  ouvrirLien(code.verification_uri);

  try {
    const added = await auth.pollDeviceCode(cfg.auth.clientId, code.device_code, code.interval, signal);
    saveAccount(added);
    account = added;
    return { username: added.username, uuid: added.uuid, type: added.type };
  } finally {
    microsoftPending = null;
  }
});

ipcMain.handle('auth:cancelMicrosoft', () => { microsoftPending?.abort(); });

/** Bascule d'un compte enregistre a l'autre. */
ipcMain.handle('accounts:select', async (_e, uuid) => {
  const stored = readAccounts().find((a) => a.uuid === uuid);
  if (!stored) throw new Error('Compte inconnu');
  store.set('activeAccount', uuid);

  account = await ready(stored);

  if (!account) throw new Error('Session expirée, reconnectez ce compte');
  return { username: account.username, uuid: account.uuid, type: account.type };
});

/** Retire un compte de la machine. Le compte lui-meme n'est pas supprime. */
ipcMain.handle('accounts:remove', async (_e, uuid) => {
  const stored = readAccounts().find((a) => a.uuid === uuid);
  if (stored?.type === 'mojang') {
    await auth.logout(cfg.auth.baseUrl, decrypt(stored.secret));
  }

  const restants = readAccounts().filter((a) => a.uuid !== uuid);
  store.set('accounts', restants);
  if (store.get('activeAccount') === uuid) {
    store.set('activeAccount', gameAccounts()[0]?.uuid ?? null);
    account = null;
  }
  return gameAccounts().length;
});

ipcMain.handle('auth:logout', async () => {
  for (const a of readAccounts()) {
    if (a.type === 'mojang') await auth.logout(cfg.auth.baseUrl, decrypt(a.secret));
  }
  await hub.revoke(cfg.auth.hubUrl, hubToken());
  forgetHub();
  account = null;
  store.delete('accounts');
  store.delete('activeAccount');
});

/** Dossiers ouverts dans l'explorateur : seulement les notres, jamais un chemin venu de l'interface. */
ipcMain.handle('open:gameDir', async (_e, id, sub) => {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
  // Sous-dossiers autorises seulement : jamais un chemin libre venu de l'interface.
  const SUBS = { screenshots: 'screenshots' };
  const dir = sub ? path.join(layout(id, APP_ID).instance, SUBS[sub] || '') : layout(id, APP_ID).instance;
  await fsp.mkdir(dir, { recursive: true });
  return shell.openPath(dir);
});

ipcMain.handle('open:dataDir', async () => {
  const dir = rootDir(APP_ID);
  await fsp.mkdir(dir, { recursive: true });
  return shell.openPath(dir);
});

ipcMain.handle('settings:ram', (_e, ram) => {
  const ceiling = ramPlafond();
  // Instance a memoire propre : son reglage a elle, le minimum du HUB pouvant passer le plafond.
  const instance = ram?.instance ? instances().find((i) => i.id === ram.instance) : null;
  if (instance && ramPour(instance).propre) {
    const plancher = Number(instance.ram.min) || 2;
    // Entier obligatoire : « -Xmx6.5G » empeche la JVM de demarrer.
    store.set(`ramInstance.${instance.id}`, Math.round(Math.max(plancher, Math.min(Math.max(ceiling, plancher), Number(ram.max) || plancher))));
    return ramPour(instance);
  }
  const max = Math.floor(Math.max(2, Math.min(ceiling, Math.round(Number(ram?.max)) || 6)));
  const value = { min: Math.min(2, max), max };
  store.set('ram', value);
  return value;
});

/**
 * Lancement d'une partie. Les echecs ne remontent pas en exception brute : ils
 * reviennent traduits (titre, explication, action), pour que l'interface
 * propose la bonne sortie au lieu d'afficher « EPERM: operation not permitted ».
 */
ipcMain.handle('game:activity', () => activity);

/** Arret force, pour un jeu qui ne repond plus. La sortie suit le chemin normal (`exit`). */
ipcMain.handle('game:stop', () => {
  if (!running) return false;
  journal.write('jeu', `arret force du processus ${running.pid}`);
  running.child.kill();
  return true;
});

ipcMain.handle('game:play', async (_e, opts = {}) => {
  // Deux clics rapproches lancaient deux installations sur les memes fichiers.
  if (running || activity) return { ok: false, guide: guide.fromError(new Error('BUSY')) };
  activity = { id: opts.id, phase: 'install', since: Date.now() };
  try {
    return await playInstance(opts);
  } finally {
    // Tant que le jeu tourne, l'activite reste ; elle se libere a sa sortie.
    if (!running) activity = null;
  }
});

async function playInstance(opts) {

  let instance;
  try {
    instance = resolveInstance(opts.id);
    await preflight();

    // Le compte suit l'instance.
    const stored = storedFor(instance);
    if (!stored) throw new Error(modeOf(instance) === 'microsoft' ? 'NEED_MICROSOFT' : 'NEED_HUB');

    // Renouvele au dernier moment : un launcher reste parfois ouvert plus d'une
    // journee, on ne lance pas une partie avec un jeton sur le point d'expirer.
    const player = await ready(stored);
    if (!player) throw new Error('Session expirée, reconnectez ce compte');
    store.set(`lastAccount.${player.type}`, player.uuid);
    account = player;
  } catch (err) {
    journal.write('erreur', `avant lancement de ${opts.id} : ${err.message}`);
    return { ok: false, guide: guide.fromError(err) };
  }

  const send = (channel, payload) => toWin(channel, { ...payload, instance: instance.id });
  net.resetDownloads();
  journal.write('jeu', `lancement de ${instance.id}${opts.repair ? ' (reparation)' : ''}`);
  const total = journal.temps(`preparation de ${instance.id}`);

  // Une ligne [temps] par etape : Java, bibliotheques, ressources, pack...
  let etape = null;
  let finEtape = null;
  const tracker = createTracker((p) => {
    if (p.label !== etape) {
      finEtape?.();
      etape = p.label;
      finEtape = journal.temps(`  ${p.label}`);
    }
    // Une connexion qui cale se note une fois, pas huit fois par seconde.
    if (p.stalled && !tracker.noted) { tracker.noted = true; journal.write('reseau', `plus aucune donnee pendant « ${p.label} »`); }
    if (!p.stalled) tracker.noted = false;
    // Meme avancement sur l'icone de la barre des taches : on peut faire autre chose en attendant.
    taskbar((p.index + (p.percent ?? 0) / 100) / (STEPS.length + 1), p.stalled ? 'paused' : p.percent === null ? 'indeterminate' : 'normal');
    send('game:progress', p);
  }, { steps: STEPS });

  // Greffes detectees sur le jeu. Une detection peut arriver avant que le HUB ait
  // donne l'identifiant de la partie : elle attend alors dans `attente`.
  const vigie = { sid: null, attente: [] };
  const remonter = (s) => {
    const token = hubToken();
    if (!token || localMode()) return;
    if (!vigie.sid) { vigie.attente.push(s); return; }
    hub.reportSignal(cfg.auth.hubUrl, token, vigie.sid, s).then((ok) => {
      if (!ok) journal.write('vigie', `${s.id} non transmis au HUB`);
    });
  };
  const signaler = (s) => {
    // Le nom du compte Windows n'a rien a faire au HUB : seul le reste du chemin compte.
    const line = redact(s.line).replace(/([A-Za-z]:\\Users\\)[^\\]+/gi, '$1…');
    journal.write('vigie', `${instance.id} : ${s.id} : ${line}`);
    remonter({ ...s, line });
  };

  let installed;
  const buildAvant = await installedBuild(instance.id);
  try {
    installed = await install(instance, tracker, {
      concurrency: reglages().concurrency,
      repair: opts.repair === true,
      account,
      onNote: (note) => journal.write('jeu', note),
    });
    tracker.stop();
    taskbar(-1);
    finEtape?.();
    total();
    store.set(`installed.${instance.id}`, true);
    // Quoi de neuf : les notes des publications que le joueur vient de recevoir.
    if (Number.isInteger(installed.build)) {
      store.set(`installedBuild.${instance.id}`, installed.build);
      const notes = packNotes(instance, buildAvant, installed.build);
      if (notes.length) send('game:event', { type: 'whatsnew', name: instance.name, build: installed.build, notes });
    }
    // Une reparation repare, rien de plus : le joueur relance quand il veut. Lancer
    // dans la foulee surprenait, et masquait le resultat de la verification.
    if (opts.repair) {
      journal.write('jeu', `reparation de ${instance.id} terminee`);
      const b = installed.bilan || {};
      notify(`${instance.name} : fichiers vérifiés`, b.remplaces ? `${b.remplaces} fichier${b.remplaces > 1 ? 's' : ''} remplacé${b.remplaces > 1 ? 's' : ''}.` : 'Tout était en ordre.', { instance: instance.id });
      return { ok: true, repaired: true, bilan: b };
    }
    // « Installer » installe : le joueur lance quand il veut, comme apres une reparation.
    if (opts.only) {
      journal.write('jeu', `installation de ${instance.id} terminee`);
      notify(`${instance.name} est installé`, 'Tout est prêt : il ne reste qu\u2019à cliquer sur Jouer.', { instance: instance.id });
      return { ok: true, installed: true };
    }
    store.set(`lastPlayed.${instance.id}`, Date.now());

    const ram = ramPour(instance);
    if (ram.propre) journal.write('jeu', `memoire de ${instance.id} : ${ram.max} Go (minimum ${ram.plancher || 'aucun'})`);
    // Distances, images par seconde et plein ecran choisis dans le launcher.
    // Seuls les reglages changes dans le launcher depuis le dernier lancement sont reecrits :
    // ceux modifies en jeu restent.
    const appliques = await options.applyGameSettings(path.join(installed.paths.instance, 'options.txt'), reglagesJeu(), store.get(`optionsAppliquees.${instance.id}`) || {})
      .catch((err) => { journal.write('jeu', `options.txt non modifie : ${err.message}`); return null; });
    if (appliques) store.set(`optionsAppliquees.${instance.id}`, appliques);
    running = launch(installed, account, {
      minRam: ram.min,
      maxRam: ram.max,
      gc: reglagesJeu().gc,
      ...(!reglagesJeu().fullscreen && reglagesJeu().width && reglagesJeu().height ? { width: reglagesJeu().width, height: reglagesJeu().height } : {}),
      // « Elysium - 26.3 » plutot que « Minecraft* 26.3 » : on sait quel serveur
      // tourne, dans la barre des taches comme dans Alt+Tab.
      addMods: [...await launcherMods(instance.minecraft), ...await customMods(instance, installed)],
      windowTitle: `${instance.name} - ${instance.minecraft}`,
      onLog: (text) => { watchWindow(text); consoleJeu(text); },
      // Greffe detectee sur le jeu (agent a chaud, debogueur...) : notee tout de
      // suite, pour qu'elle reste au journal meme si la triche s'efface ensuite.
      vigie: installed.vigie === true,
      onSignal: installed.vigie === true ? signaler : undefined,
    });
  } catch (err) {
    tracker.stop();
    taskbar(-1);
    finEtape?.('interrompue');
    if (net.downloadsCancelled()) {
      net.resetDownloads();
      journal.write('jeu', `installation de ${instance.id} annulee par le joueur`);
      return { ok: false, annule: true };
    }
    journal.write('erreur', `lancement de ${instance.id} : ${err.stack || err.message}`);
    const conseil = guide.fromError(err);
    notify(`${instance.name} : préparation interrompue`, conseil.title);
    return { ok: false, guide: conseil };
  }

  journal.write('jeu', `processus ${running.pid} demarre`);
  activity = { id: instance.id, phase: 'starting', since: Date.now() };
  send('game:event', { type: 'started', pid: running.pid });
  // Courbes de la page du serveur : processeur et memoire du jeu, plafond de memoire compris.
  const ramMax = (ramPour(instance).max || 0) * 1024 ** 3;
  const stopTelemetry = telemetry.start(running.pid, (m) => send('game:event', { type: 'telemetry', ...m, ramMax }));
  showPresence(instance, 'starting', Date.now());
  taskbar(1, 'indeterminate');

  // Java met de dix secondes a une minute avant d'ouvrir sa fenetre. Le launcher
  // reste visible pendant ce temps (« Demarrage de Minecraft »), puis se range :
  // se reduire tout de suite donnait un ecran vide, comme si rien ne se passait.
  const debut = journal.temps('ouverture de la fenetre du jeu');
  let ouverte = false;
  const fenetreOuverte = (comment) => {
    if (ouverte || !running) return;
    ouverte = true;
    clearTimeout(repli);
    taskbar(-1);
    debut(comment);
    activity = { id: instance.id, phase: 'playing', since: Date.now() };
    enJeuDepuis = activity.since;
    send('game:event', { type: 'window', since: activity.since });
    showPresence(instance, 'playing', activity.since);
    if (reglagesJeu().surLancement !== 'garder') win?.minimize();
  };
  // Temps de jeu : de l'ouverture de la fenetre a la sortie. Un jeu qui plante
  // avant d'ouvrir sa fenetre ne compte pas.
  let enJeuDepuis = 0;
  // Si aucune ligne connue ne passe (version future du jeu), on se range quand meme.
  const repli = setTimeout(() => fenetreOuverte('delai de repli'), 45000);
  watchWindow = (text) => { if (WINDOW_READY.test(text)) fenetreOuverte('vue dans le journal du jeu'); };

  // Statistiques du serveur : la partie est signalee au HUB, confirmee toutes
  // les cinq minutes, fermee a la sortie. Sans reponse du HUB, rien ne change
  // pour le joueur.
  const token = hubToken();
  let partie = null;
  let pouls = null;
  if (token && !localMode()) {
    // L'UUID du compte de jeu permet au serveur de retrouver la partie quand le joueur se connecte.
    hub.startSession(cfg.auth.hubUrl, token, instance.id, { launcherVersion: app.getVersion(), build: instance.build ?? null, gameUuid: installed.vigie === true ? account.uuid : undefined })
      .then((sid) => {
        partie = sid;
        vigie.sid = sid;
        if (sid) for (const s of vigie.attente.splice(0)) remonter(s);
        if (sid) pouls = setInterval(() => hub.updateSession(cfg.auth.hubUrl, token, sid, 'heartbeat'), 5 * 60 * 1000);
      });
  }
  // Nouvelle version du modpack publiee pendant la partie : preparee en fond.
  let prepa = null;
  let prepaEnCours = false;
  const preparer = async () => {
    if (prepaEnCours || !running) return;
    prepaEnCours = true;
    try {
      const r = await prepareUpdate(instance, { build: installed.build, onNote: (n) => journal.write('jeu', n) });
      if (r?.fichiers) send('game:event', { type: 'prepared', build: r.build, fichiers: r.fichiers });
    } catch (err) {
      journal.write('jeu', `preparation de la mise a jour impossible : ${err.message}`);
    } finally { prepaEnCours = false; }
  };
  prepa = setInterval(preparer, 15 * 60 * 1000);

  running.done.then(async (result) => {
    clearInterval(prepa);
    stopTelemetry();
    running = null;
    activity = null;
    taskbar(-1);
    watchWindow = () => {};
    clearTimeout(repli);
    clearInterval(pouls);
    if (partie) hub.updateSession(cfg.auth.hubUrl, token, partie, 'end');
    showPresence(null);
    journal.write('jeu', `fin du jeu, code ${result.code}${result.crash ? ', rapport de plantage' : ''}`);
    if (enJeuDepuis) {
      const duree = Date.now() - enJeuDepuis;
      store.set(`playtime.${instance.id}`, (store.get(`playtime.${instance.id}`) || 0) + duree);
      const st = store.get(`stats.${instance.id}`) || {};
      store.set(`stats.${instance.id}`, { sessions: (st.sessions || 0) + 1, record: Math.max(st.record || 0, duree), premiere: st.premiere || enJeuDepuis });
    }
    const bilan = { playtime: store.get(`playtime.${instance.id}`) || 0, lastPlayed: store.get(`lastPlayed.${instance.id}`) || 0 };
    // Les mods personnels actifs : un plantage qui les designe se regle sans l'equipe du serveur.
    const perso = installed.allowCustomMods
      ? (await mods.listCustom(installed.paths.instance).catch(() => [])).filter((m) => m.enabled && m.id).map((m) => ({ id: m.id, name: m.name }))
      : [];
    const conseil = guide.fromCrash(result.crash || result.tail, { custom: perso });
    if (result.crash) {
      // Masque avant ecriture : ce fichier finit souvent colle sur Discord.
      const report = redact(result.crash);
      const file = path.join(installed.paths.logs, `crash-${Date.now()}.txt`);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, report);
      send('game:event', { type: 'crash', report, guide: conseil, file, ...bilan });
    } else {
      send('game:event', { type: 'exit', code: result.code, tail: redact(result.tail || ''), guide: conseil, ...bilan });
    }
    win?.restore();
    // Mise a jour du launcher prete et partie quittee normalement : on l'installe
    // tout de suite. Apres un plantage, le joueur doit d'abord lire ce qui s'est passe.
    if (!result.crash && result.code === 0 && updateState.state === 'ready' && majVerifiee && reglages().autoUpdate) {
      journal.write('maj', `installation de ${updateState.version} a la sortie du jeu`);
      setTimeout(() => { if (!running && !activity) { installerEtQuitter(); } }, 4000);
    }
  });

  return { ok: true, pid: running.pid };
}

/**
 * Notification Windows, seulement si le joueur regarde ailleurs : une longue
 * installation se laisse tourner en fond, autant dire quand elle est finie.
 * Un clic ramene le launcher devant.
 */
function notify(title, body, vue = null) {
  if (!win || win.isDestroyed()) return;
  if (win.isFocused() && !win.isMinimized()) return;
  win.flashFrame(true);
  win.once('focus', () => win.flashFrame(false));
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: themedIcon() });
  n.on('click', () => {
    // Notification cliquee apres la fermeture du launcher : plus rien a ramener.
    if (!win || win.isDestroyed()) return;
    montrer(vue);
  });
  n.show();
}

/** Avancement sur l'icone de la barre des taches ; -1 l'efface. */
function taskbar(value, mode = 'normal') {
  if (!win || win.isDestroyed()) return;
  win.setProgressBar(value < 0 ? -1 : Math.min(Math.max(value, 0.02), 1), { mode: value < 0 ? 'none' : mode });
}

/** Lignes du jeu qui annoncent sa fenetre : creation du rendu ou du moteur audio. */
const WINDOW_READY = /Backend library|OpenGL debug|Sound engine started|OpenAL initialized|Reloading ResourceManager/;
let watchWindow = () => {};

/**
 * Verifications avant de telecharger quoi que ce soit : mieux vaut prevenir
 * « disque plein » que de laisser une installation echouer a mi-chemin.
 */
async function preflight() {
  const dir = rootDir(APP_ID);
  await fsp.mkdir(dir, { recursive: true });
  const s = await fsp.statfs(dir).catch(() => null);
  if (!s) return;
  const freeGb = (s.bavail * s.bsize) / 1024 ** 3;
  if (freeGb < 1.5) throw new Error(`DISK_FULL:${freeGb.toFixed(1)} Go`);
}

/* ------------------------------------------------------------ diagnostic */

ipcMain.handle('diagnostic:run', async () => {
  const fin = journal.temps('diagnostic');
  const accounts = readAccounts();
  const comptes = [];
  if (!localMode()) {
    const profile = hubProfile();
    comptes.push(profile
      ? { section: 'Comptes', label: 'Profil du HUB', status: 'ok', detail: profile.username }
      : { section: 'Comptes', label: 'Profil du HUB', status: 'ko', detail: 'aucun : reconnectez-vous avec Discord' });
  }
  const msa = accounts.find((a) => a.type === 'msa');
  if (!msa && !localMode()) {
    comptes.push({ section: 'Comptes', label: 'Compte Minecraft', status: 'ko', detail: 'aucun : ajoutez votre compte Microsoft' });
  }
  if (msa) {
    // Le jeton Minecraft vit 24 h et se renouvelle seul ; une echeance tres
    // depassee veut dire que le renouvellement echoue depuis longtemps.
    const late = msa.expiresAt && Date.now() - msa.expiresAt > 30 * 24 * 3600 * 1000;
    comptes.push({ section: 'Comptes', label: 'Compte Microsoft', status: late ? 'warn' : 'ok', detail: late ? `${msa.username}, à reconnecter` : msa.username });
  }

  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const items = await diagnostic.run({
    hubUrl: cfg.auth.hubUrl,
    authUrl: cfg.auth.baseUrl,
    hubToken: hubToken(),
    dataDir: rootDir(APP_ID),
    ramGb: store.get('ram', cfg.ram).max,
    javaBin: path.join(rootDir(APP_ID), 'java', 'java-runtime-epsilon', 'bin', exe),
    accounts: comptes,
  });
  fin(`${items.filter((i) => i.status === 'ko').length} echec(s)`);

  const signe = { ok: 'OK ', warn: '!! ', ko: 'XX ' };
  const report = redact([
    `Diagnostic du launcher du HUB, ${new Date().toLocaleString('fr-FR')}`,
    `Launcher ${app.getVersion()} · ${os.type()} ${os.release()} · ${Math.round(os.totalmem() / 1024 ** 3)} Go`,
    '',
    ...items.map((i) => `${signe[i.status]} [${i.section}] ${i.label} : ${i.detail}`),
    '',
    '--- fin du journal ---',
    journal.tail(40),
  ].join('\n'));
  journal.write('diagnostic', items.map((i) => `${i.status} ${i.label}`).join(', '));
  return { items, report };
});

ipcMain.handle('diagnostic:copy', (_e, text) => { clipboard.writeText(redact(String(text || ''))); return true; });

/**
 * Journaux d'un serveur : liste, lecture (fin du fichier, jetons masques) et
 * partage par un lien. L'interface designe un journal par sa cle, jamais par
 * un chemin.
 */
async function logFile(id, key) {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
  const found = (await logs.list(layout(id, APP_ID))).find((l) => l.key === key);
  if (!found) throw new Error('Ce journal n\u2019existe pas encore');
  return found;
}

ipcMain.handle('logs:list', async (_e, id) => {
  if (!instances().some((i) => i.id === id)) throw new Error('Instance inconnue');
  return (await logs.list(layout(id, APP_ID))).map(({ key, label, mtime, size }) => ({ key, label, mtime, size }));
});

ipcMain.handle('logs:read', async (_e, id, key) => logs.read((await logFile(id, key)).file));

/** Le partage passe par le compte du HUB : sans lui, personne a qui rattacher le journal. */
function hubAccess() {
  const token = hubToken();
  if (localMode() || !token) throw new Error('Connectez-vous au HUB pour partager un journal');
  return { hubUrl: cfg.auth.hubUrl, token };
}

ipcMain.handle('logs:share', async (_e, id, key) => {
  const found = await logFile(id, key);
  const { url, id: lien } = await logs.share(found.file, {
    ...hubAccess(),
    kind: key,
    instance: id,
    launcherVersion: app.getVersion(),
  });
  journal.write('info', `journal « ${found.label} » de ${id} partage : ${url}`);
  clipboard.writeText(url);
  ouvrirLien(url);
  return { url, id: lien };
});

ipcMain.handle('logs:unshare', async (_e, lien) => {
  await logs.unshare(lien, hubAccess());
  journal.write('info', `journal partage ${lien} retire`);
  return true;
});

ipcMain.handle('logs:reveal', async (_e, id, key) => { shell.showItemInFolder((await logFile(id, key)).file); });

ipcMain.handle('open:logs', async () => {
  const dir = path.join(rootDir(APP_ID), 'logs');
  await fsp.mkdir(dir, { recursive: true });
  return shell.openPath(dir);
});

ipcMain.handle('open:external', (_e, url) => {
  // Seul http(s) part vers le navigateur : pas de file: ni de protocole exotique.
  ouvrirLien(url);
});

ipcMain.on('window:minimize', () => win?.minimize());
ipcMain.on('window:toggleMaximize', () => {
  if (!win) return;
  if (win.isFullScreen()) win.setFullScreen(false);
  else if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('window:toggleFullScreen', () => win?.setFullScreen(!win.isFullScreen()));
ipcMain.on('window:close', () => {
  // Zone de notification active : la croix range le launcher, Quitter est dans le menu de l'icone.
  if (reglages().zone && !quitter && zone) { win?.hide(); return; }
  app.quit();
});
ipcMain.on('window:show', (_e, vue) => montrer(vue));

/* ----------------------------------------------------------------- amis */

/**
 * Amis du HUB (voir src/core/friends.js et AMIS.md). Sans compte du HUB ou en
 * mode developpement, pas d'amis : la page l'affiche au lieu d'une erreur.
 */
const friends = require('../core/friends');

function friendsAccess() {
  const token = hubToken();
  if (localMode() || !token) throw new Error('Connectez-vous au HUB pour retrouver vos amis');
  return { hubUrl: cfg.auth.hubUrl, token };
}

ipcMain.handle('friends:snapshot', async () => {
  const { hubUrl, token } = friendsAccess();
  const snap = await friends.snapshot(hubUrl, token);
  // « Rejoindre » n'a de sens que pour un serveur de la bibliotheque du joueur.
  const mine = new Set(instances().map((i) => i.id));
  for (const f of snap.friends) {
    if (f && f.playing) f.playing.joinable = Boolean(f.playing.instance && mine.has(f.playing.instance));
  }
  return snap;
});
ipcMain.handle('friends:search', (_e, q) => { const a = friendsAccess(); return friends.search(a.hubUrl, a.token, q); });
ipcMain.handle('friends:suggestions', () => { const a = friendsAccess(); return friends.suggestions(a.hubUrl, a.token); });
ipcMain.handle('friends:request', (_e, userId) => { const a = friendsAccess(); return friends.request(a.hubUrl, a.token, userId); });
ipcMain.handle('friends:respond', (_e, id, action) => { const a = friendsAccess(); return friends.respond(a.hubUrl, a.token, id, action); });
ipcMain.handle('friends:cancel', (_e, id) => { const a = friendsAccess(); return friends.cancel(a.hubUrl, a.token, id); });
ipcMain.handle('friends:remove', (_e, userId) => { const a = friendsAccess(); return friends.remove(a.hubUrl, a.token, userId); });
ipcMain.handle('friends:presence', (_e, change) => { const a = friendsAccess(); return friends.presence(a.hubUrl, a.token, change || {}); });

// Signe de vie du launcher ouvert, pour que les amis le voient en ligne meme
// sans ouvrir la page Amis. Silencieux : un HUB injoignable ne gene rien.
setInterval(() => {
  const token = hubToken();
  if (localMode() || !token) return;
  friends.presence(cfg.auth.hubUrl, token, {}).catch(() => {});
}, 60 * 1000).unref?.();

// Messagerie des amis et groupes (voir AMIS.md).
ipcMain.handle('friends:chatPoll', (_e, opts) => { const a = friendsAccess(); return friends.chatPoll(a.hubUrl, a.token, opts || {}); });
ipcMain.handle('friends:chatOpen', (_e, friendId) => { const a = friendsAccess(); return friends.chatOpen(a.hubUrl, a.token, friendId); });
ipcMain.handle('friends:chatHistory', (_e, id, before) => { const a = friendsAccess(); return friends.chatHistory(a.hubUrl, a.token, id, before); });
ipcMain.handle('friends:chatSend', (_e, id, text) => { const a = friendsAccess(); return friends.chatSend(a.hubUrl, a.token, id, text); });
ipcMain.handle('friends:groupCreate', (_e, name, members) => { const a = friendsAccess(); return friends.groupCreate(a.hubUrl, a.token, name, members); });
ipcMain.handle('friends:groupRename', (_e, id, name) => { const a = friendsAccess(); return friends.groupRename(a.hubUrl, a.token, id, name); });
ipcMain.handle('friends:groupInvite', (_e, id, userId) => { const a = friendsAccess(); return friends.groupInvite(a.hubUrl, a.token, id, userId); });
ipcMain.handle('friends:groupLeave', (_e, id) => { const a = friendsAccess(); return friends.groupLeave(a.hubUrl, a.token, id); });
require('./chat')({ access: friendsAccess, instances, instanceDir: (id) => layout(id, APP_ID).instance, activity: () => activity });
