'use strict';
const net = require('node:net');

/**
 * Statut Discord (« Rich Presence ») : le profil du joueur affiche le serveur
 * sur lequel il joue, avec son logo et depuis combien de temps.
 *
 * Sans dependance : le client Discord ecoute sur un tube local
 * (`discord-ipc-0` a `9`). Chaque trame = operation (u32 LE), longueur (u32 LE),
 * puis du JSON. Operation 0 : poignee de main avec l'identifiant de
 * l'application ; 1 : commande (SET_ACTIVITY) ; 2 : fermeture.
 *
 * Tout echec est silencieux : Discord ferme, absent ou qui redemarre ne doit
 * jamais gener le lancement. Le statut voulu est garde, et repose des que
 * Discord revient (nouvel essai toutes les 20 s tant qu'il y a quelque chose a
 * montrer).
 */

const RETRY_MS = 20 * 1000;

function pipePath(n) {
  if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${n}`;
  const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || '/tmp';
  return `${dir.replace(/\/$/, '')}/discord-ipc-${n}`;
}

function frame(op, data) {
  const json = Buffer.from(JSON.stringify(data), 'utf8');
  const head = Buffer.alloc(8);
  head.writeUInt32LE(op, 0);
  head.writeUInt32LE(json.length, 4);
  return Buffer.concat([head, json]);
}

/** Premier tube qui repond, ou null. */
function connect(n = 0) {
  if (n > 9) return Promise.resolve(null);
  return new Promise((resolve) => {
    const sock = net.createConnection(pipePath(n));
    const fail = () => { sock.destroy(); resolve(connect(n + 1)); };
    sock.once('connect', () => { sock.off('error', fail); resolve(sock); });
    sock.once('error', fail);
  });
}

/**
 * Une connexion par application : changer de serveur peut changer
 * d'application (« Joue a Everglades » plutot que « Joue a Hub du RP »).
 */
function createPresence({ log = () => {} } = {}) {
  let sock = null;
  let appId = null;
  let ready = false;
  let wanted = null; // { appId, activity } ou null
  let timer = null;
  let nonce = 0;
  let connecting = false;

  const close = () => {
    ready = false;
    appId = null;
    if (sock) { try { sock.write(frame(2, {})); } catch { /* deja ferme */ } sock.destroy(); }
    sock = null;
  };

  const send = () => {
    if (!ready || !sock) return;
    sock.write(frame(1, {
      cmd: 'SET_ACTIVITY',
      args: { pid: process.pid, activity: wanted?.activity || null },
      nonce: String(++nonce),
    }));
  };

  async function sync() {
    clearTimeout(timer);
    if (!wanted) { close(); return; }
    if (sock && appId === wanted.appId) { send(); return; }
    if (connecting) return;
    close();
    connecting = true;
    const target = wanted.appId;
    const s = await connect().catch(() => null);
    connecting = false;
    if (!s) { timer = setTimeout(sync, RETRY_MS); return; }
    if (!wanted || wanted.appId !== target) { s.destroy(); sync(); return; }

    sock = s;
    appId = target;
    let buf = Buffer.alloc(0);
    s.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const len = buf.readUInt32LE(4);
        if (buf.length < 8 + len) break;
        const op = buf.readUInt32LE(0);
        let msg = null;
        try { msg = JSON.parse(buf.subarray(8, 8 + len).toString('utf8')); } catch { /* trame illisible */ }
        buf = buf.subarray(8 + len);
        if (op === 1 && msg?.evt === 'READY') { ready = true; send(); }
        if (op === 1 && msg?.evt === 'ERROR') log(`discord : ${msg.data?.message || 'erreur'}`);
        // Identifiant d'application inconnu, par exemple : Discord ferme.
        if (op === 2) log(`discord : connexion refusee (${msg?.message || msg?.code || '?'})`);
      }
    });
    s.on('close', () => {
      if (sock !== s) return;
      sock = null;
      ready = false;
      appId = null;
      if (wanted) timer = setTimeout(sync, RETRY_MS);
    });
    s.on('error', () => {});
    s.write(frame(0, { v: 1, client_id: target }));
  }

  return {
    /** Statut a montrer ; null l'efface. */
    set(id, activity) {
      wanted = id && activity ? { appId: String(id), activity } : null;
      sync().catch(() => {});
    },
    clear() { wanted = null; sync().catch(() => {}); },
    dispose() { wanted = null; clearTimeout(timer); close(); },
  };
}

/** Texte limite a ce que Discord accepte (2 a 128 caracteres). */
const field = (s) => {
  const t = String(s || '').trim().slice(0, 128);
  return t.length >= 2 ? t : t ? `${t} ` : undefined;
};

const httpsOnly = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);
const cleanButtons = (buttons) => buttons.filter((b) => httpsOnly(b?.url)).slice(0, 2)
  .map((b) => ({ label: String(b.label).slice(0, 32), url: b.url }));

/**
 * Le nom affiche (« Joue a Everglades ») : Discord prend `name` a la place du
 * nom de l'application, verifie le 15/11/2026 (il le renvoie tel quel dans sa
 * reponse). `status_display_type` 0 = ce nom dans la liste des membres. Un
 * client Discord plus ancien l'ignore et montre le nom de l'application.
 */
function base(name, { details, state, since, image, imageText, buttons = [] }) {
  const a = {
    name: field(name),
    status_display_type: 0,
    details: field(details),
    state: field(state),
    timestamps: since ? { start: Math.floor(since) } : undefined,
    assets: image ? { large_image: image, large_text: field(imageText) } : undefined,
    buttons: cleanButtons(buttons),
    instance: false,
  };
  if (!a.buttons.length) delete a.buttons;
  return a;
}

/**
 * Statut d'une partie : le nom du serveur, le HUB seulement en description.
 * `logo` doit etre une adresse https publique : Discord la telecharge
 * lui-meme (le HUB sert les logos sans jeton, par empreinte).
 */
function activityFor(instance, { phase, since, buttons = [] }) {
  return base(instance.name, {
    details: phase === 'playing' ? (instance.tagline || 'En jeu') : 'Lancement du jeu',
    state: 'Via le Hub du RP',
    since,
    image: httpsOnly(instance.logo),
    imageText: instance.name,
    buttons,
  });
}

/** Statut du launcher ouvert, hors partie. */
function launcherActivity({ since, logo, buttons = [] }) {
  return base('Hub du RP - Launcher', {
    details: 'Choisit son serveur',
    since,
    image: httpsOnly(logo),
    imageText: 'Hub du RP',
    buttons,
  });
}

module.exports = { createPresence, activityFor, launcherActivity, frame };
