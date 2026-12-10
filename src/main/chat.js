'use strict';

/**
 * Messagerie enrichie des amis : images, captures du jeu, liens, reactions,
 * invitations en partie et groupes. Branchee depuis main.js par une seule
 * ligne ; tout ce qu'elle sait du reste du launcher lui est passe ici.
 *
 * Aucun chemin ne vient de l'interface : une capture se designe par son
 * instance et son nom de fichier, verifies l'un et l'autre.
 */

const path = require('node:path');
const fsp = require('node:fs/promises');
const { BrowserWindow, dialog, ipcMain, nativeImage } = require('electron');
const friends = require('../core/friends');

const SCREENSHOT = /^[\w .()-]{1,120}\.(png|jpe?g)$/i;
const MAX_SCREENSHOTS = 240;
const THUMB = { width: 256, height: 144 };
const MAX_THUMBS = 600;
const MAX_PIECES = 10;
const MAX_IMAGE = 8 * 1024 * 1024;
/** Sous la limite d'un message (9 Mo), avec la marge de l'enveloppe multipart. */
const MAX_BATCH = 8.8 * 1024 * 1024;
const GIF = (b) => b.length > 3 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46;

/**
 * Une capture 4K en PNG depasse vite 8 Mo : elle repart en JPEG, puis
 * reduite si besoin. Les GIF restent tels quels (l'animation compte plus).
 */
function lighten(buf) {
  if (buf.length <= MAX_IMAGE || GIF(buf)) return buf;
  let img = nativeImage.createFromBuffer(buf);
  if (img.isEmpty()) return buf;
  let out = img.toJPEG(90);
  for (let i = 0; out.length > MAX_IMAGE && i < 4; i++) {
    const { width } = img.getSize();
    img = img.resize({ width: Math.round(width * 0.75), quality: 'good' });
    out = img.toJPEG(85);
  }
  return out;
}

function batches(list) {
  const out = [];
  let cur = [];
  let size = 0;
  for (const b of list) {
    if (cur.length && (cur.length >= 4 || size + b.length > MAX_BATCH)) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(b);
    size += b.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * @param {object} deps
 * @param {() => { hubUrl: string, token: string }} deps.access  jeton du HUB, ou erreur lisible
 * @param {() => Array<{ id: string, name: string }>} deps.instances  bibliotheque du joueur
 * @param {(id: string) => string} deps.instanceDir  dossier de jeu d'une instance
 * @param {() => ({ id: string } | null)} deps.activity  partie en cours
 */
module.exports = function setupChat({ access, instances, instanceDir, activity }) {
  const mine = () => new Set(instances().map((i) => i.id));

  /** « Rejoindre » sur une invitation n'a de sens que pour un serveur de la bibliotheque. */
  function joinable(list, ids = mine()) {
    for (const m of list || []) if (m && m.card && m.card.type === 'game') m.card.joinable = ids.has(m.card.instance);
    return list;
  }

  const posted = (r) => {
    joinable([r.message]);
    return r;
  };

  ipcMain.handle('chat:poll', async (_e, opts) => {
    const a = access();
    const r = await friends.chatPoll(a.hubUrl, a.token, opts || {});
    if (r.open) {
      const ids = mine();
      joinable(r.open.messages, ids);
      joinable(r.open.changed, ids);
    }
    return r;
  });

  ipcMain.handle('chat:history', async (_e, id, before) => {
    const a = access();
    const r = await friends.chatHistory(a.hubUrl, a.token, id, before);
    joinable(r.messages);
    return r;
  });

  ipcMain.handle('chat:post', async (_e, id, payload) => {
    const a = access();
    return posted(await friends.chatPost(a.hubUrl, a.token, id, payload || {}));
  });

  /**
   * `items` : `{ data }` (octets colles ou deposes) ou `{ screenshot: { instance, name } }`.
   * Plus de quatre images, ou trop lourdes ensemble : plusieurs messages, le
   * texte et la citation partent avec le premier. Rend la liste des envois.
   */
  ipcMain.handle('chat:images', async (_e, id, items, payload) => {
    const a = access();
    const list = [];
    for (const it of (Array.isArray(items) ? items : []).slice(0, MAX_PIECES)) {
      const raw = it && it.screenshot ? await readScreenshot(it.screenshot.instance, it.screenshot.name) : it && it.data ? Buffer.from(it.data) : null;
      if (raw) list.push(lighten(raw));
    }
    const out = [];
    let first = true;
    for (const batch of batches(list)) {
      out.push(posted(await friends.chatImages(a.hubUrl, a.token, id, batch, first ? payload || {} : {})));
      first = false;
    }
    return out;
  });

  ipcMain.handle('chat:edit', async (_e, id, messageId, text) => {
    const a = access();
    return posted(await friends.chatEdit(a.hubUrl, a.token, id, messageId, text));
  });
  ipcMain.handle('chat:delete', (_e, id, messageId) => { const a = access(); return friends.chatDelete(a.hubUrl, a.token, id, messageId); });
  ipcMain.handle('chat:react', (_e, id, messageId, emoji, on) => { const a = access(); return friends.chatReact(a.hubUrl, a.token, id, messageId, emoji, on); });
  ipcMain.handle('chat:typing', (_e, id) => { const a = access(); return friends.chatTyping(a.hubUrl, a.token, id); });
  ipcMain.handle('chat:forward', async (_e, toId, fromId, messageId, text) => {
    const a = access();
    return (await friends.chatForward(a.hubUrl, a.token, toId, fromId, messageId, text)).map(posted);
  });
  ipcMain.handle('chat:player', async (_e, userId) => {
    const a = access();
    const p = await friends.playerCard(a.hubUrl, a.token, userId);
    // Meme regle que la liste d'amis : « Rejoindre » seulement pour un serveur de la bibliotheque.
    if (p.playing && typeof p.playing === 'object') p.playing.joinable = Boolean(p.playing.instance && mine().has(p.playing.instance));
    return p;
  });
  ipcMain.handle('chat:groupLook', (_e, id, look) => { const a = access(); return friends.groupLook(a.hubUrl, a.token, id, look || {}); });
  ipcMain.handle('chat:groupLogo', (_e, id, data) => { const a = access(); return friends.groupLogo(a.hubUrl, a.token, id, data ? Buffer.from(data) : null); });
  /* -------------------------------------------------------------- profil */

  /** `dataUrl` : image en data: (choisie dans la page), ou null pour la retirer. */
  ipcMain.handle('chat:profileImage', (_e, kind, dataUrl) => {
    const a = access();
    if (dataUrl === null || dataUrl === undefined) return friends.profileImage(a.hubUrl, a.token, kind, null);
    const m = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
    if (!m) throw new Error('Format refusé : png, jpg, webp ou gif');
    return friends.profileImage(a.hubUrl, a.token, kind, Buffer.from(m[2], 'base64'));
  });

  /** Selecteur natif : choisit l'image, l'envoie, rend le profil (null si annule). */
  ipcMain.handle('chat:chooseProfileImage', async (e, kind) => {
    if (kind !== 'avatar' && kind !== 'banner') throw new Error('Image inconnue');
    const a = access();
    const win = BrowserWindow.fromWebContents(e.sender) || undefined;
    const r = await dialog.showOpenDialog(win, {
      title: kind === 'avatar' ? 'Avatar' : 'Bannière',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: kind === 'avatar' ? ['png', 'jpg', 'jpeg', 'webp', 'gif'] : ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const st = await fsp.stat(r.filePaths[0]);
    if (st.size > MAX_IMAGE) throw new Error('Image trop lourde (8 Mo au plus)');
    return friends.profileImage(a.hubUrl, a.token, kind, await fsp.readFile(r.filePaths[0]));
  });

  ipcMain.handle('chat:groupRespond', (_e, id, action) => { const a = access(); return friends.groupRespond(a.hubUrl, a.token, id, action); });
  ipcMain.handle('chat:link', (_e, url) => { const a = access(); return friends.chatLink(a.hubUrl, a.token, url); });

  /** Partie en cours, pour l'invitation : seulement un serveur de la bibliotheque. */
  ipcMain.handle('chat:myGame', () => {
    const act = activity();
    if (!act || !act.id) return null;
    const inst = instances().find((i) => i.id === act.id);
    return inst ? { id: inst.id, name: inst.name || inst.id } : null;
  });

  /* ------------------------------------------------------------ captures */

  function screenshotsDir(instance) {
    if (!mine().has(instance)) throw new Error('Serveur inconnu');
    return path.join(instanceDir(instance), 'screenshots');
  }

  async function readScreenshot(instance, name) {
    const n = String(name || '');
    if (!SCREENSHOT.test(n) || path.basename(n) !== n) throw new Error('Capture introuvable');
    const dir = screenshotsDir(String(instance || ''));
    const file = path.resolve(dir, n);
    if (path.dirname(file) !== path.resolve(dir)) throw new Error('Capture introuvable');
    return fsp.readFile(file);
  }

  /**
   * Miniatures de la galerie : petites images JPEG en data:, gardees en
   * memoire par fichier et date de modification. Le renderer ne recoit jamais
   * le fichier complet pour la grille.
   */
  const thumbs = new Map();
  async function thumbnail(file, mtime) {
    const cle = `${file}|${mtime}`;
    if (thumbs.has(cle)) return thumbs.get(cle);
    let img = null;
    try {
      img = await nativeImage.createThumbnailFromPath(file, THUMB);
    } catch {
      // Miniature systeme indisponible : on reduit l'image nous-memes.
    }
    if (!img || img.isEmpty()) {
      const full = nativeImage.createFromPath(file);
      img = full.isEmpty() ? null : full.resize({ width: THUMB.width, quality: 'good' });
    }
    const url = img ? `data:image/jpeg;base64,${img.toJPEG(72).toString('base64')}` : null;
    if (thumbs.size >= MAX_THUMBS) thumbs.delete(thumbs.keys().next().value);
    thumbs.set(cle, url);
    return url;
  }

  /** Captures d'un serveur, les plus recentes d'abord, prises seulement dans son dossier screenshots. */
  async function listOf(id) {
    const dir = screenshotsDir(id);
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const stats = await Promise.all(entries.filter((e) => e.isFile() && SCREENSHOT.test(e.name)).map(async (e) => {
      const st = await fsp.stat(path.join(dir, e.name)).catch(() => null);
      return st ? { name: e.name, at: st.mtimeMs, size: st.size } : null;
    }));
    return stats.filter(Boolean).sort((x, y) => y.at - x.at);
  }

  /**
   * Galerie : captures d'un serveur (sans choix, celui dont la capture est la
   * plus recente), `limit` au plus, avec miniatures et liste des serveurs.
   */
  ipcMain.handle('chat:screenshots', async (_e, wanted, limit) => {
    const lib = instances().map((i) => ({ id: i.id, name: i.name || i.id }));
    const max = Math.max(12, Math.min(MAX_SCREENSHOTS, Number(limit) || 48));
    let instance = lib.some((i) => i.id === wanted) ? wanted : null;
    let all = instance ? await listOf(instance) : [];
    if (!instance) {
      let best = null;
      for (const i of lib) {
        const l = await listOf(i.id);
        if (l.length && (!best || l[0].at > best.all[0].at)) best = { id: i.id, all: l };
      }
      instance = best ? best.id : lib[0]?.id || null;
      all = best ? best.all : [];
    }
    const dir = instance ? screenshotsDir(instance) : null;
    const items = [];
    for (const it of all.slice(0, max)) items.push({ ...it, thumb: await thumbnail(path.join(dir, it.name), it.at) });
    return { instances: lib, instance, items, more: all.length > max };
  });
};
