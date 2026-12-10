'use strict';

/**
 * Deux modes, une seule forme de compte en sortie :
 *   { username, uuid, accessToken, xuid, type, refresh }
 *
 * - "microsoft" : device code flow. Aucun mot de passe ne transite par le
 *   launcher, l'utilisateur valide dans son navigateur. C'est ce qu'il faut
 *   pour un serveur premium.
 * - "yggdrasil" : votre propre serveur d'authentification, qui parle le
 *   protocole natif du jeu. Le launcher ne voit le mot de passe que le temps
 *   de l'echange, et ne conserve ensuite que le couple de jetons.
 */

const MS_DEVICE = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode';
const MS_TOKEN = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
const XBL = 'https://user.auth.xboxlive.com/user/authenticate';
const XSTS = 'https://xsts.auth.xboxlive.com/xsts/authorize';
const MC_LOGIN = 'https://api.minecraftservices.com/authentication/login_with_xbox';
const MC_PROFILE = 'https://api.minecraftservices.com/minecraft/profile';
// Le tenant `consumers` est impose par Microsoft pour le scope XboxLive.signin.
const SCOPE = 'XboxLive.signin offline_access';

/**
 * Refus d'Xbox Live, traduits. Les codes viennent de la documentation du
 * protocole ; sans eux le joueur ne voit qu'un nombre a dix chiffres.
 */
const XERR = {
  2148916227: 'Ce compte est banni du Xbox Live.',
  2148916233: "Ce compte Microsoft n'a pas encore de profil Xbox : ouvrez une fois minecraft.net ou xbox.com pour le creer.",
  2148916235: "Le Xbox Live n'est pas disponible dans le pays de ce compte.",
  2148916236: 'Ce compte doit verifier son age sur la page Xbox.',
  2148916237: 'Ce compte doit verifier son age sur la page Xbox.',
  2148916238: "Ce compte est un compte enfant : un adulte doit l'ajouter a une famille Microsoft.",
};

/** Erreurs du portail d'identite Microsoft, quand la faute vient de notre configuration. */
function explainAzure(data) {
  const text = `${data.error || ''} ${data.error_description || ''}`;
  if (/AADSTS700016/.test(text)) return "L'application Microsoft (auth.clientId) est introuvable : identifiant errone.";
  if (/AADSTS7000218|unauthorized_client/.test(text)) {
    return "L'application Microsoft refuse ce type de connexion : activez « Autoriser les flux de clients publics » dans Azure.";
  }
  if (/AADSTS50020|AADSTS9002331/.test(text)) {
    return "L'application Microsoft n'accepte pas les comptes personnels : type de compte a corriger dans Azure.";
  }
  if (data.error === 'expired_token') return 'Le code a expire, recommencez.';
  if (data.error === 'authorization_declined') return 'Connexion refusee sur la page Microsoft.';
  if (data.error === 'invalid_grant') return 'Session Microsoft expiree : reconnectez ce compte.';
  return `Microsoft : ${data.error_description || data.error || 'erreur inconnue'}`;
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  return { ok: res.ok, data: await res.json().catch(() => ({})) };
}

/** Etape 1 : demande un code que l'utilisateur saisit sur microsoft.com/link. */
async function startDeviceCode(clientId) {
  const { ok, data } = await postForm(MS_DEVICE, { client_id: clientId, scope: SCOPE });
  // Sans ce controle, un identifiant errone affichait « Saisissez le code undefined ».
  if (!ok || !data.user_code) throw new Error(explainAzure(data));
  return data; // { user_code, verification_uri, device_code, interval, expires_in }
}

/** Etape 2 : sondage jusqu'a validation, puis chaine Xbox Live -> Minecraft. */
async function pollDeviceCode(clientId, deviceCode, interval = 5, signal) {
  for (;;) {
    await new Promise((r) => setTimeout(r, interval * 1000));
    if (signal?.aborted) throw new Error('Connexion annulée');

    const { ok, data } = await postForm(MS_TOKEN, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: clientId,
      device_code: deviceCode,
    });
    if (ok) return finishMicrosoft(data.access_token, data.refresh_token);
    if (data.error === 'authorization_pending') continue;
    if (data.error === 'slow_down') { interval += 5; continue; }
    throw new Error(explainAzure(data));
  }
}

/**
 * Renouvelle un compte Microsoft sans rien demander au joueur.
 *
 * Le jeton Minecraft ne vit que 24 heures, le jeton de renouvellement
 * Microsoft plusieurs mois tant qu'il sert. Microsoft en emet un nouveau a
 * chaque usage : c'est celui-la qu'il faut garder, l'ancien peut cesser de
 * fonctionner.
 */
async function refreshMicrosoft(clientId, refreshToken) {
  const { ok, data } = await postForm(MS_TOKEN, {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
    scope: SCOPE,
  });
  if (!ok) throw new Error(explainAzure(data));
  return finishMicrosoft(data.access_token, data.refresh_token || refreshToken);
}

async function finishMicrosoft(msAccessToken, refresh) {
  // Le prefixe `d=` est requis pour un jeton emis par une application Azure.
  const xbl = await postJSON(XBL, {
    Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${msAccessToken}` },
    RelyingParty: 'http://auth.xboxlive.com',
    TokenType: 'JWT',
  });
  if (!xbl.ok) throw new Error(`Xbox Live a refusé la connexion (HTTP ${xbl.status})`);

  const xsts = await postJSON(XSTS, {
    Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.data.Token] },
    RelyingParty: 'rp://api.minecraftservices.com/',
    TokenType: 'JWT',
  });
  if (!xsts.ok) {
    throw new Error(XERR[xsts.data.XErr] || `Xbox Live a refusé la connexion (code ${xsts.data.XErr || xsts.status})`);
  }

  const { uhs, xid: xuid } = xsts.data.DisplayClaims.xui[0];
  const mc = await postJSON(MC_LOGIN, { identityToken: `XBL3.0 x=${uhs};${xsts.data.Token}` });

  // 403 ici, c'est l'application qui n'est pas autorisee a utiliser l'API
  // Minecraft, pas le joueur : l'autorisation se demande a Microsoft par
  // formulaire. Le dire clairement evite de chercher la faute chez le joueur.
  if (mc.status === 403) {
    throw new Error("Cette application n'est pas encore autorisée par Microsoft à utiliser l'API Minecraft.");
  }
  if (!mc.ok) throw new Error(`Minecraft a refusé la connexion (HTTP ${mc.status})`);

  const res = await fetch(MC_PROFILE, { headers: { Authorization: `Bearer ${mc.data.access_token}` } });
  if (res.status === 404) throw new Error('Ce compte Microsoft ne possède pas Minecraft Java.');
  if (!res.ok) throw new Error(`Profil Minecraft : HTTP ${res.status}`);
  const profile = await res.json();

  return {
    username: profile.name,
    uuid: profile.id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5'),
    accessToken: mc.data.access_token,
    // Marge d'une minute : mieux vaut renouveler un peu tot qu'echouer au lancement.
    expiresAt: Date.now() + ((mc.data.expires_in || 86400) - 60) * 1000,
    xuid,
    type: 'msa',
    refresh,
  };
}

/* ------------------------------------------------- serveur maison (Yggdrasil) */

/**
 * Notre serveur parle le protocole Yggdrasil, celui que le client Minecraft
 * utilise nativement. Le jeton rendu ici est donc exactement celui que le
 * serveur de jeu validera via hasJoined : pas de format intermediaire, pas de
 * mod a ecrire.
 */
async function yggdrasil(baseUrl, route, body) {
  let res;
  try {
    res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    // "fetch failed" ne dit rien a un joueur, et pas grand-chose de plus a nous.
    const cause = err.cause?.code === 'ENOTFOUND' ? `serveur introuvable (${new URL(baseUrl).hostname})` : 'connexion impossible';
    throw new Error(`Serveur d'authentification injoignable : ${cause}`);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(translate(data));
  return data;
}

/** Les messages Yggdrasil sont en anglais et destines au client, pas au joueur. */
function translate(data) {
  const message = data.errorMessage || data.error || 'Erreur inconnue';
  if (/Invalid credentials/i.test(message)) return 'Identifiants incorrects';
  if (/Invalid token/i.test(message)) return 'Session expiree, reconnectez-vous';
  return message;
}

function toAccount(data) {
  const profile = data.selectedProfile;
  return {
    username: profile.name,
    uuid: profile.id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5'),
    accessToken: data.accessToken,
    clientToken: data.clientToken,
    type: 'mojang',
  };
}

/**
 * clientToken identifie la machine, pas la session : il reste le meme d'un
 * lancement a l'autre, ce qui permet au serveur de refuser un jeton recopie
 * ailleurs et de deconnecter proprement les autres postes.
 */
async function login(baseUrl, username, password, clientToken) {
  const data = await yggdrasil(baseUrl, '/authserver/authenticate', {
    agent: { name: 'Minecraft', version: 1 },
    username,
    password,
    clientToken,
  });
  return toAccount(data);
}

/** Relance sans mot de passe tant que le jeton est valide. */
async function refresh(baseUrl, accessToken, clientToken) {
  try {
    const data = await yggdrasil(baseUrl, '/authserver/refresh', { accessToken, clientToken });
    return toAccount(data);
  } catch {
    return null;
  }
}

async function validate(baseUrl, accessToken, clientToken) {
  const res = await fetch(`${baseUrl}/authserver/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken, clientToken }),
  });
  return res.status === 204;
}

async function logout(baseUrl, accessToken) {
  await fetch(`${baseUrl}/authserver/invalidate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken }),
  }).catch(() => {});
}

/**
 * Compte fictif, pour developper sans serveur d'authentification.
 *
 * L'UUID est calcule comme le fait un serveur vanilla sans authentification
 * (v3 de "OfflinePlayer:<pseudo>"), donc il correspond a celui que l'authserver
 * attribuera plus tard en UUID_MODE=offline : les mondes solo crees en mode
 * fictif restent les memes une fois connecte pour de vrai.
 *
 * Le jeton rendu n'a aucune valeur : aucun serveur en online-mode ne l'acceptera.
 * C'est voulu, et c'est pour cela que le mode est refuse dans un build package.
 */
function loginOffline(username) {
  const md5 = require('node:crypto').createHash('md5').update(`OfflinePlayer:${username}`, 'utf8').digest();
  md5[6] = (md5[6] & 0x0f) | 0x30;
  md5[8] = (md5[8] & 0x3f) | 0x80;
  const hex = md5.toString('hex');
  return {
    username,
    uuid: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    accessToken: '0'.repeat(32),
    clientToken: '0'.repeat(32),
    type: 'offline',
    offline: true,
  };
}

async function register(baseUrl, { email, username, password }) {
  const res = await fetch(`${baseUrl}/account/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, username, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Inscription refusee (HTTP ${res.status})`);
  return data;
}

module.exports = { startDeviceCode, pollDeviceCode, refreshMicrosoft, finishMicrosoft, login, refresh, validate, logout, register, loginOffline };
