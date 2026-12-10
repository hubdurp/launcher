'use strict';
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { redact } = require('./redact');

/**
 * Journaux consultables depuis le launcher, et leur partage par un lien.
 *
 * Le joueur qui demande de l'aide n'a plus a chercher un fichier dans
 * %APPDATA% : il ouvre le journal, clique sur Partager et colle le lien. Le
 * texte passe par le meme masquage que le reste (jetons), et le nom du compte
 * Windows est retire des chemins.
 */

/** Ce que l'interface affiche : la fin du fichier suffit, et reste fluide. */
const VIEW_BYTES = 400 * 1024;
/** Limites du HUB : 10 Mio et 25 000 lignes. On garde la fin, la ou est l'erreur. */
const SHARE_BYTES = 9 * 1024 * 1024;
const SHARE_LINES = 24000;

function clean(text) {
  const user = os.userInfo().username;
  let out = redact(text);
  if (user && user.length > 1) out = out.split(`\\${user}\\`).join('\\[vous]\\').split(`/${user}/`).join('/[vous]/');
  return out;
}

async function newest(dir, test) {
  const names = await fsp.readdir(dir).catch(() => []);
  let best = null;
  for (const name of names.filter(test)) {
    const st = await fsp.stat(path.join(dir, name)).catch(() => null);
    if (st?.isFile() && (!best || st.mtimeMs > best.mtime)) best = { file: path.join(dir, name), mtime: st.mtimeMs, size: st.size };
  }
  return best;
}

/** Journaux disponibles pour un serveur : `paths` vient de `layout()`. */
async function list(paths) {
  const out = [];
  const add = async (key, label, file) => {
    const st = await fsp.stat(file).catch(() => null);
    if (st?.isFile() && st.size > 0) out.push({ key, label, file, mtime: st.mtimeMs, size: st.size });
  };
  await add('jeu', 'Jeu', path.join(paths.instance, 'logs', 'latest.log'));
  // Rapport de Minecraft, ou a defaut celui que le launcher a garde.
  const crash = await newest(path.join(paths.instance, 'crash-reports'), (n) => n.endsWith('.txt'))
    || await newest(paths.logs, (n) => /^crash-\d+\.txt$/.test(n));
  if (crash) out.push({ key: 'plantage', label: 'Dernier plantage', ...crash });
  await add('launcher', 'Launcher', path.join(paths.logs, 'launcher.log'));
  return out;
}

/** Fin d'un fichier, sans le charger en entier. */
async function tail(file, max) {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - max);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    // Coupe en debut de ligne : pas de ligne tronquee ni de caractere casse.
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return { text, truncated: start > 0, size };
  } finally {
    await handle.close();
  }
}

async function read(file) {
  const t = await tail(file, VIEW_BYTES);
  return { ...t, text: clean(t.text) };
}

/**
 * Publie le journal sur le HUB, au nom du joueur connecte, et rend l'adresse
 * de sa page. Le HUB le garde trente jours ; le joueur peut le retirer avant.
 */
async function share(file, { hubUrl, token, kind, instance, launcherVersion }) {
  const t = await tail(file, SHARE_BYTES);
  const lines = clean(t.text).split('\n');
  const content = lines.slice(-SHARE_LINES).join('\n');
  if (!content.trim()) throw new Error('Ce journal est vide');
  const res = await fetch(`${hubUrl}/api/launcher/logs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ content, kind, instance, launcherVersion }),
    signal: AbortSignal.timeout(60000),
  }).catch(() => { throw new Error('Le HUB ne répond pas : vérifiez votre connexion'); });
  const json = await res.json().catch(() => null);
  if (res.status === 401) throw new Error('Votre session a expiré : reconnectez-vous pour partager un journal');
  // Seule une page du HUB s'ouvre dans le navigateur, quoi que dise la reponse.
  const base = `${hubUrl.replace(/\/+$/, '')}/journal/`;
  if (!res.ok || typeof json?.url !== 'string' || !json.url.startsWith(base) || !/^[\w-]{11}$/.test(json.id || '')) {
    throw new Error(json?.error ? `Partage refusé : ${json.error}` : `Le HUB a refusé le journal (HTTP ${res.status})`);
  }
  return { url: json.url, id: json.id };
}

/** Retire un journal partage par ce joueur. */
async function unshare(id, { hubUrl, token }) {
  if (!/^[\w-]{11}$/.test(id)) throw new Error('Lien inconnu');
  const res = await fetch(`${hubUrl}/api/launcher/logs/${id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  }).catch(() => { throw new Error('Le HUB ne répond pas : vérifiez votre connexion'); });
  // Deja retire ou expire : le resultat est le meme pour le joueur.
  if (!res.ok && res.status !== 404) throw new Error(`Le HUB n'a pas retiré le journal (HTTP ${res.status})`);
}

module.exports = { list, read, share, unshare, clean };
