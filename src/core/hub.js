'use strict';

/**
 * API du hub vue du launcher : la liste des instances ouvertes au joueur.
 *
 * Le hub decide seul de ce qu'un joueur voit. Le launcher n'embarque plus de
 * liste : ajouter un serveur ou ouvrir un acces se fait dans le panneau
 * d'administration, sans nouvelle version du launcher.
 */

/** Le slug devient un nom de dossier sur le disque du joueur : on le verifie. */
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}$/;

class HubTokenError extends Error {}

async function fetchInstances(hubUrl, token) {
  const res = await fetch(`${hubUrl}/api/launcher/instances`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401) throw new HubTokenError('Jeton du hub refuse');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { instances } = await res.json();
  return (instances || []).filter((i) => SLUG.test(String(i.id)));
}

/** Actualites du HUB et des instances du joueur, epinglees d'abord. */
async function fetchNews(hubUrl, token) {
  const res = await fetch(`${hubUrl}/api/launcher/news`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401) throw new HubTokenError('Jeton du hub refuse');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { items } = await res.json();
  // Seules les images et les liens en https passent : rien d'autre ne s'affiche
  // ni ne s'ouvre depuis une actualite.
  const https = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : null);
  return (items || []).map((n) => ({ ...n, image: https(n.image), url: https(n.url) }));
}

/** Profil du HUB : nom et avatar Discord du joueur. */
async function fetchProfile(hubUrl, token) {
  const res = await fetch(`${hubUrl}/api/launcher/me`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401) throw new HubTokenError('Jeton du hub refuse');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { discordId, username, avatar } = await res.json();
  return { discordId, username, avatar };
}

/** Deconnexion : le jeton cesse de fonctionner cote hub. Un echec n'empeche rien. */
async function revoke(hubUrl, token) {
  if (!token) return;
  await fetch(`${hubUrl}/api/launcher/token`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

/**
 * Parties, pour les statistiques des serveurs : debut, signe de vie, fin.
 * Jamais bloquant : si le HUB ne repond pas, la partie se joue quand meme.
 */
async function startSession(hubUrl, token, instanceId, info) {
  try {
    const res = await fetch(`${hubUrl}/api/launcher/instances/${encodeURIComponent(instanceId)}/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(info),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return (await res.json()).id || null;
  } catch {
    return null;
  }
}

async function updateSession(hubUrl, token, sessionId, action) {
  await fetch(`${hubUrl}/api/launcher/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

/**
 * Greffe detectee sur le jeu (voir signalWatcher dans launch.js), envoyee au HUB
 * pendant la partie : le serveur de jeu la lit a la connexion du joueur. Rend
 * false si le HUB ne l'a pas prise, pour que l'appelant puisse reessayer.
 */
async function reportSignal(hubUrl, token, sessionId, signal) {
  try {
    const res = await fetch(`${hubUrl}/api/launcher/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'signal', signal: { kind: signal.id, line: signal.line, at: signal.at } }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

module.exports = { fetchInstances, fetchNews, fetchProfile, revoke, startSession, updateSession, reportSignal, HubTokenError };
