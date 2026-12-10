'use strict';
const http = require('node:http');
const os = require('node:os');
const { randomBytes, timingSafeEqual } = require('node:crypto');

/**
 * Appairage du launcher avec le compte du hub.
 *
 * Deux chemins. La boucle locale est la voie normale : le launcher écoute sur
 * 127.0.0.1, le navigateur système fait l'authentification Discord et lui
 * renvoie le jeton. C'est ce que recommande la RFC 8252 pour les applications
 * natives, et le joueur est souvent déjà connecté dans son navigateur.
 *
 * Le code à saisir sert de repli : certains pare-feux et antivirus interdisent
 * l'écoute locale, et il permet aussi de valider depuis un téléphone.
 *
 * Dans les deux cas, le jeton obtenu est échangé contre une session Yggdrasil
 * auprès de l'authserver. Le mot de passe n'existe nulle part dans la chaîne.
 */

const LOOPBACK_TIMEOUT_MS = 5 * 60 * 1000;

/** Version du launcher, montrée au joueur sur la page de validation du code. */
function launcherVersion() {
  try { return require('electron').app.getVersion(); } catch { return null; }
}

/**
 * Échange le code de retour de la boucle locale contre les jetons. Le HUB ne
 * met plus le jeton dans l'URL de 127.0.0.1 (historique du navigateur,
 * extensions) : seulement un code à usage unique de 60 s, échangé ici en POST.
 */
async function claimCode(hubUrl, code) {
  const res = await fetch(`${hubUrl}/api/launcher/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pollSecret: code }),
  });
  const data = await res.json().catch(() => ({}));
  if (data.status !== 'ok' || !data.hubToken) throw new Error('Le HUB a refusé le code de connexion');
  return { token: data.token || null, hubToken: data.hubToken };
}

/** Comparaison à temps constant, sur des chaînes de longueur libre. */
function sameState(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Boucle locale. Rend { url, waitForToken, cancel } : l'appelant ouvre `url`
 * dans le navigateur du système, puis attend { token, hubToken }.
 *
 * `token` s'échange contre la session de jeu ; `hubToken` ouvre l'API du hub
 * (instances autorisées et leurs fichiers).
 */
async function startLoopback(hubUrl) {
  const state = randomBytes(24).toString('base64url');
  let settle;
  const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }

    let token = url.searchParams.get('token');
    let hubToken = url.searchParams.get('hubToken');
    const code = url.searchParams.get('code');
    const returned = url.searchParams.get('state');

    // Retour par code (HUB à jour) : le state d'abord, puis l'échange. Un HUB
    // plus ancien renvoie encore le jeton lui-même, accepté plus bas.
    if (code && /^[0-9a-f]{64}$/.test(code) && returned && sameState(returned, state)) {
      try {
        ({ token, hubToken } = await claimCode(hubUrl, code));
      } catch {
        respond(res, 400, 'Connexion refusée', 'Vous pouvez fermer cette page et réessayer depuis le launcher.');
        return;
      }
    }

    // Le state est la seule protection contre un site tiers qui ferait ouvrir
    // cette adresse : sans lui, n'importe qui pourrait nous glisser un jeton.
    // Le jeton d'API du hub suffit : `token` (session de jeu du HUB) n'est emis
    // que pour un compte qui a un pseudo, et le launcher ne s'en sert plus. L'exiger
    // refusait tout joueur sans pseudo sur le site, c'est-a-dire presque tous.
    if (!hubToken || !returned || !sameState(returned, state)) {
      respond(res, 400, 'Requête invalide', 'Vous pouvez fermer cette page et réessayer depuis le launcher.');
      return;
    }

    respond(res, 200, 'Launcher connecté', 'Vous pouvez fermer cette page et retourner sur le launcher.');
    close();
    settle.resolve({ token, hubToken });
  });

  const close = () => { clearTimeout(timer); try { server.close(); } catch { /* déjà fermé */ } };
  const timer = setTimeout(() => { close(); settle.reject(new Error('Délai dépassé')); }, LOOPBACK_TIMEOUT_MS);

  // Port 0 : le système en attribue un libre, donc rien à réserver ni à ouvrir
  // dans le pare-feu de façon permanente.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  // `retour=code` : le HUB renvoie un code à échanger plutôt que le jeton.
  const url = `${hubUrl}/launcher?state=${encodeURIComponent(state)}&port=${port}&retour=code`;

  return { url, port, waitForToken: () => result, cancel: () => { close(); settle.reject(new Error('Annulé')); } };
}

function respond(res, status, title, message) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:16px/1.6 system-ui;background:#0f1116;color:#e8eaf0;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><h1 style="font-size:20px">${title}</h1><p style="opacity:.7">${message}</p></div>`);
}

/**
 * Repli par code. Rend { code, verificationUrl, waitForToken, cancel }.
 * Le pollSecret ne quitte jamais le launcher : c'est lui qui autorise la
 * récupération du jeton, une seule fois.
 */
async function startCode(hubUrl, clientToken) {
  const res = await fetch(`${hubUrl}/api/launcher/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Version et système sont montrés au joueur avant qu'il valide le code.
    body: JSON.stringify({ clientToken, launcherVersion: launcherVersion(), platform: `${process.platform} ${os.release()}` }),
  });
  if (!res.ok) throw new Error(`Le site a refusé la demande (HTTP ${res.status})`);
  const pairing = await res.json();

  let cancelled = false;
  const waitForToken = async () => {
    const deadline = new Date(pairing.expiresAt).getTime();
    const interval = (pairing.interval || 3) * 1000;

    while (!cancelled) {
      await new Promise((r) => setTimeout(r, interval));
      if (Date.now() > deadline) throw new Error('Le code a expiré');

      const poll = await fetch(`${hubUrl}/api/launcher/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pollSecret: pairing.pollSecret }),
      }).then((r) => r.json()).catch(() => ({ status: 'pending' }));

      if (poll.status === 'ok') return { token: poll.token, hubToken: poll.hubToken || null };
      if (poll.status === 'no_username') throw new Error('Choisissez un pseudo sur le site, puis réessayez');
      if (poll.status === 'expired') throw new Error('Le code a expiré');
      if (poll.status === 'used') throw new Error('Ce code a déjà servi');
      if (poll.status === 'unknown') throw new Error('Demande introuvable');
    }
    throw new Error('Annulé');
  };

  return {
    code: pairing.code,
    verificationUrl: pairing.verificationUrl,
    waitForToken,
    cancel: () => { cancelled = true; },
  };
}

/** Échange le jeton du hub contre une session de jeu auprès de l'authserver. */
async function exchange(authUrl, token, clientToken) {
  const res = await fetch(`${authUrl}/authserver/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, clientToken }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.errorMessage || `Échange refusé (HTTP ${res.status})`);

  const profile = data.selectedProfile;
  return {
    username: profile.name,
    uuid: profile.id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5'),
    accessToken: data.accessToken,
    clientToken: data.clientToken,
    type: 'mojang',
  };
}

module.exports = { startLoopback, startCode, exchange };
