'use strict';

/**
 * Amis du HUB vus du launcher : liste, recherche, demandes, presence.
 *
 * Tout passe par le HUB avec le jeton du joueur, comme hub.js. Les amis ne
 * viennent pas de Discord : Discord reserve la liste d'amis aux applications
 * qu'il approuve. Voir AMIS.md.
 */

const { HubTokenError } = require('./hub');

/** Identifiants rendus par le HUB (cuid) : on ne fabrique jamais d'URL avec autre chose. */
const ID = /^[a-z0-9]{10,40}$/i;
const MODES = ['online', 'away', 'dnd', 'invisible'];
const BADGE_COLORS = ['gris', 'argent', 'ardoise', 'or', 'emeraude', 'azur', 'rubis', 'amethyste'];

/** `raw` : corps deja forme (`{ type, data }`), pour l'envoi d'images. */
async function call(hubUrl, token, method, path, body, raw = null) {
  const res = await fetch(`${hubUrl}/api/launcher/friends${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(raw ? { 'Content-Type': raw.type } : body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: raw ? raw.data : body !== undefined ? JSON.stringify(body) : undefined,
    // Une image de 8 Mo sur une connexion lente ne tient pas en 8 s.
    signal: AbortSignal.timeout(raw ? 90000 : 8000),
  });
  if (res.status === 401) throw new HubTokenError('Jeton du hub refuse');
  const data = await res.json().catch(() => ({}));
  // Le HUB explique ses refus en francais (liste pleine, trop de demandes) : on les relaie tels quels.
  if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
  return data;
}

const checkId = (id) => {
  if (!ID.test(String(id))) throw new Error('Identifiant invalide');
  return encodeURIComponent(id);
};

/** Seules les images en https s'affichent, comme pour les actualites. */
// Ces adresses finissent aussi dans des url("...") CSS : ni guillemet, ni parenthese, ni espace.
const https = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'()\\<>]+$/i.test(u) ? u : null);
const cleanUser = (u) => (u && typeof u === 'object'
  ? {
    ...u,
    avatar: https(u.avatar),
    ...(u.avatarUrl !== undefined ? { avatarUrl: https(u.avatarUrl) } : {}),
    ...(u.bannerUrl !== undefined ? { bannerUrl: https(u.bannerUrl) } : {}),
  }
  : null);

/** Profil renvoye par le HUB : images en https seulement. */
const cleanProfile = (p) => (p && typeof p === 'object'
  ? { ...p, bio: typeof p.bio === 'string' ? p.bio.slice(0, 160) : null, avatarUrl: https(p.avatarUrl), bannerUrl: https(p.bannerUrl) }
  : p);

async function snapshot(hubUrl, token) {
  const d = await call(hubUrl, token, 'GET', '');
  return {
    me: cleanUser(d.me),
    friends: (d.friends || []).map(cleanUser),
    incoming: (d.incoming || []).map((r) => ({ ...r, user: cleanUser(r.user) })),
    outgoing: (d.outgoing || []).map((r) => ({ ...r, user: cleanUser(r.user) })),
  };
}

async function search(hubUrl, token, query) {
  const q = String(query || '').trim().slice(0, 32);
  if (q.length < 2) return [];
  const d = await call(hubUrl, token, 'GET', `/search?q=${encodeURIComponent(q)}`);
  return (d.results || []).map(cleanUser);
}

async function suggestions(hubUrl, token) {
  const d = await call(hubUrl, token, 'GET', '/suggestions');
  return (d.results || []).map(cleanUser);
}

/** Rend `sent` ou `friends` (l'autre nous avait deja demande). */
async function request(hubUrl, token, userId) {
  checkId(userId);
  return (await call(hubUrl, token, 'POST', '/requests', { to: userId })).state;
}

async function respond(hubUrl, token, requestId, action) {
  if (action !== 'accept' && action !== 'decline') throw new Error('Action inconnue');
  await call(hubUrl, token, 'POST', `/requests/${checkId(requestId)}`, { action });
}

async function cancel(hubUrl, token, requestId) {
  await call(hubUrl, token, 'DELETE', `/requests/${checkId(requestId)}`);
}

async function remove(hubUrl, token, userId) {
  await call(hubUrl, token, 'DELETE', `/${checkId(userId)}`);
}

/** `{ mode?, customStatus? }` ; un objet vide ne fait que signaler le launcher ouvert. */
async function presence(hubUrl, token, change = {}) {
  const body = {};
  if (change.mode !== undefined) {
    if (!MODES.includes(change.mode)) throw new Error('Statut inconnu');
    body.mode = change.mode;
  }
  if (change.customStatus !== undefined) body.customStatus = change.customStatus === null ? null : String(change.customStatus).slice(0, 80);
  if (change.friendRequests !== undefined) {
    if (!['everyone', 'fof', 'nobody'].includes(change.friendRequests)) throw new Error('Réglage inconnu');
    body.friendRequests = change.friendRequests;
  }
  if (change.groupInvites !== undefined) {
    if (!['ask', 'friends', 'nobody'].includes(change.groupInvites)) throw new Error('Réglage inconnu');
    body.groupInvites = change.groupInvites;
  }
  if (change.bio !== undefined) body.bio = change.bio === null ? null : String(change.bio).slice(0, 160);
  if (change.badge !== undefined) body.badge = change.badge === null ? null : String(change.badge).slice(0, 16);
  if (change.badgeColor !== undefined) {
    if (change.badgeColor !== null && !BADGE_COLORS.includes(change.badgeColor)) throw new Error('Couleur de badge inconnue');
    body.badgeColor = change.badgeColor;
  }
  return cleanProfile(await call(hubUrl, token, 'POST', '/presence', body));
}

/**
 * Avatar ou banniere du profil (`kind` : avatar ou banner). `data` : octets
 * de l'image, ou null pour la retirer. Rend le profil a jour.
 */
async function profileImage(hubUrl, token, kind, data) {
  if (kind !== 'avatar' && kind !== 'banner') throw new Error('Image inconnue');
  if (data === null || data === undefined) return cleanProfile(await call(hubUrl, token, 'DELETE', `/profile/${kind}`));
  const { buf, ext } = checkImage(data);
  if (kind === 'banner' && ext === 'gif') throw new Error('GIF refusé pour la bannière');
  return cleanProfile(await call(hubUrl, token, 'POST', `/profile/${kind}`, undefined, { type: IMAGE_TYPES[ext], data: buf }));
}

/* ------------------------------------------------------------ messagerie */

const cleanUsers = (map) => {
  const out = {};
  if (map && typeof map === 'object') for (const [k, u] of Object.entries(map)) if (ID.test(k)) out[k] = cleanUser(u);
  return out;
};

/** Images du HUB : https seulement, comme les avatars. */
function cleanMessage(m) {
  if (!m || typeof m !== 'object') return m;
  return {
    ...m,
    images: Array.isArray(m.images)
      ? m.images.map((i) => ({ url: https(i?.url), thumb: https(i?.thumb), w: Number(i?.w) || 0, h: Number(i?.h) || 0 })).filter((i) => i.url)
      : [],
    reactions: Array.isArray(m.reactions) ? m.reactions.filter((r) => r && typeof r.e === 'string' && r.e.length <= 32) : [],
  };
}

/** Logo de groupe : pictogramme (cle courte), image https, couleur #rrggbb. */
function cleanLogo(l) {
  if (!l || typeof l !== 'object') return null;
  return {
    icon: typeof l.icon === 'string' && /^[a-z]{1,16}$/.test(l.icon) ? l.icon : null,
    image: https(l.image),
    color: typeof l.color === 'string' && /^#[0-9a-f]{6}$/i.test(l.color) ? l.color.toLowerCase() : null,
  };
}

const cleanMessages = (list) => (Array.isArray(list) ? list.map(cleanMessage) : []);

/**
 * Sondage : conversations avec non lus, et messages neufs de `open` apres
 * `since` (curseur numerique). Le HUB marque `open` comme lue. `rev` : derniere
 * retouche connue (modification, suppression, reaction), rendues dans `changed`.
 */
async function chatPoll(hubUrl, token, { open = null, since = null, rev = null } = {}) {
  const q = new URLSearchParams();
  if (open) q.set('open', decodeURIComponent(checkId(open)));
  if (Number.isInteger(since) && since >= 0) q.set('since', String(since));
  if (open && Number.isInteger(rev) && rev >= 0) q.set('rev', String(rev));
  const s = q.toString();
  const d = await call(hubUrl, token, 'GET', `/messages${s ? `?${s}` : ''}`);
  return {
    unread: Number(d.unread) || 0,
    conversations: (d.conversations || []).map((c) => (c && Array.isArray(c.members)
      ? { ...c, logo: cleanLogo(c.logo), members: c.members.map(cleanUser), pending: (Array.isArray(c.pending) ? c.pending : []).map(cleanUser) }
      : c)),
    invites: (Array.isArray(d.invites) ? d.invites : []).filter((i) => i && ID.test(String(i.id))).map((i) => ({ ...i, logo: cleanLogo(i.logo), by: cleanUser(i.by) })),
    open: d.open
      ? {
        ...d.open,
        messages: cleanMessages(d.open.messages),
        changed: cleanMessages(d.open.changed),
        users: cleanUsers(d.open.users),
        typing: (Array.isArray(d.open.typing) ? d.open.typing : []).filter((x) => ID.test(String(x))),
      }
      : null,
  };
}

/** Conversation avec un ami, creee au besoin. Rend son identifiant. */
async function chatOpen(hubUrl, token, friendId) {
  checkId(friendId);
  return (await call(hubUrl, token, 'POST', '/messages', { to: friendId })).id;
}

async function chatHistory(hubUrl, token, conversationId, before) {
  const b = Number.isInteger(before) && before > 0 ? `?before=${before}` : '';
  const d = await call(hubUrl, token, 'GET', `/messages/${checkId(conversationId)}${b}`);
  return { ...d, messages: cleanMessages(d.messages), users: cleanUsers(d.users) };
}

/** Rend le message tel que le HUB l'a enregistre. */
async function chatSend(hubUrl, token, conversationId, text) {
  return (await chatPost(hubUrl, token, conversationId, { text })).message;
}

const replyId = (v) => (Number.isInteger(v) && v > 0 ? v : undefined);

/** `{ text, replyTo?, game? }` ; rend `{ message, users }`. */
async function chatPost(hubUrl, token, conversationId, payload = {}) {
  const t = String(payload.text ?? '');
  const game = typeof payload.game === 'string' && /^[a-z0-9][a-z0-9-]{1,59}$/i.test(payload.game) ? payload.game : undefined;
  if (!t.trim() && !game) throw new Error('Message vide');
  const d = await call(hubUrl, token, 'POST', `/messages/${checkId(conversationId)}`, {
    text: t.slice(0, 1200),
    replyTo: replyId(payload.replyTo),
    game,
  });
  return { message: cleanMessage(d.message), users: cleanUsers(d.users) };
}

const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_BODY = 9 * 1024 * 1024;
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

/** Type reel d'apres les premiers octets ; le HUB refait la meme verification. */
function sniff(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Verifie une image avant envoi ; rend `{ buf, ext }` ou leve une erreur lisible. */
function checkImage(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
  if (!buf.length) throw new Error('Image vide');
  if (buf.length > MAX_IMAGE) throw new Error('Image trop lourde (8 Mo au plus)');
  const ext = sniff(buf);
  if (!ext) throw new Error('Format refusé : png, jpg, webp ou gif');
  return { buf, ext };
}

/**
 * Images (4 au plus) et texte facultatif, en un seul formulaire multipart
 * forme ici : la taille exacte part dans Content-Length, que le HUB exige.
 */
async function chatImages(hubUrl, token, conversationId, images, payload = {}) {
  const list = (Array.isArray(images) ? images : []).slice(0, 4).map(checkImage);
  if (!list.length) throw new Error('Aucune image');
  const boundary = `----hub${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const parts = [];
  const field = (name, value) => parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  const text = String(payload.text ?? '').slice(0, 1200);
  if (text.trim()) field('text', text);
  const r = replyId(payload.replyTo);
  if (r) field('replyTo', String(r));
  list.forEach(({ buf, ext }, i) => {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="image-${i + 1}.${ext}"\r\nContent-Type: ${IMAGE_TYPES[ext]}\r\n\r\n`));
    parts.push(buf);
    parts.push(Buffer.from('\r\n'));
  });
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
  if (body.length > MAX_BODY) throw new Error('Envoi trop lourd (9 Mo au plus par message)');
  const d = await call(hubUrl, token, 'POST', `/messages/${checkId(conversationId)}/images`, undefined, {
    type: `multipart/form-data; boundary=${boundary}`,
    data: body,
  });
  return { message: cleanMessage(d.message), users: cleanUsers(d.users) };
}

const checkMsg = (id) => {
  if (!Number.isInteger(id) || id <= 0) throw new Error('Message introuvable');
  return id;
};

async function chatEdit(hubUrl, token, conversationId, messageId, text) {
  const d = await call(hubUrl, token, 'PATCH', `/messages/${checkId(conversationId)}/${checkMsg(messageId)}`, { text: String(text ?? '').slice(0, 1200) });
  return { message: cleanMessage(d.message), users: cleanUsers(d.users) };
}

async function chatDelete(hubUrl, token, conversationId, messageId) {
  await call(hubUrl, token, 'DELETE', `/messages/${checkId(conversationId)}/${checkMsg(messageId)}`);
}

async function chatReact(hubUrl, token, conversationId, messageId, emoji, on) {
  const e = String(emoji || '');
  if (!e || e.length > 32) throw new Error('Réaction invalide');
  await call(hubUrl, token, 'POST', `/messages/${checkId(conversationId)}/${checkMsg(messageId)}/reactions`, { emoji: e, on: on !== false });
}

/**
 * Transfert du message `messageId` de `fromId` vers `toId`, avec un
 * commentaire facultatif. Le HUB verifie l'acces aux deux conversations.
 * Rend la liste des envois `{ message, users }`.
 */
async function chatForward(hubUrl, token, toId, fromId, messageId, text) {
  const d = await call(hubUrl, token, 'POST', `/messages/${checkId(toId)}/forward`, {
    from: decodeURIComponent(checkId(fromId)),
    message: checkMsg(messageId),
    text: String(text ?? '').slice(0, 1200),
  });
  return (Array.isArray(d) ? d : []).map((r) => ({ message: cleanMessage(r && r.message), users: cleanUsers(r && r.users) }));
}

/** Carte de profil d'un ami ou d'un membre d'un groupe partage. */
async function playerCard(hubUrl, token, userId) {
  const d = await call(hubUrl, token, 'GET', `/users/${checkId(userId)}`);
  const u = cleanUser(d) || {};
  return {
    ...u,
    bio: typeof u.bio === 'string' ? u.bio.slice(0, 160) : null,
    mutualFriends: {
      count: Number(d?.mutualFriends?.count) || 0,
      users: (Array.isArray(d?.mutualFriends?.users) ? d.mutualFriends.users : []).map(cleanUser).filter(Boolean),
    },
    mutualServers: (Array.isArray(d?.mutualServers) ? d.mutualServers : []).filter((s) => s && typeof s.name === 'string'),
  };
}

async function chatTyping(hubUrl, token, conversationId) {
  await call(hubUrl, token, 'POST', `/messages/${checkId(conversationId)}/typing`, {});
}

/** Carte d'un lien : invitation Discord, apercu de page, ou `{ kind: 'none' }`. */
async function chatLink(hubUrl, token, url) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u) || u.length > 2000) return { kind: 'none' };
  const d = await call(hubUrl, token, 'GET', `/links?url=${encodeURIComponent(u)}`);
  if (d.kind === 'discord') return { ...d, icon: https(d.icon) };
  return d;
}

async function groupCreate(hubUrl, token, name, members) {
  const ids = (Array.isArray(members) ? members : []).filter((m) => ID.test(String(m)));
  return (await call(hubUrl, token, 'POST', '/groups', { name: String(name || '').slice(0, 40), members: ids })).id;
}

async function groupRename(hubUrl, token, conversationId, name) {
  await call(hubUrl, token, 'PATCH', `/groups/${checkId(conversationId)}`, { name: String(name || '').slice(0, 40) });
}

async function groupInvite(hubUrl, token, conversationId, userId) {
  checkId(userId);
  await call(hubUrl, token, 'POST', `/groups/${checkId(conversationId)}/members`, { userId });
}

/** Invitation de groupe recue : `accept` ou `decline`. */
async function groupRespond(hubUrl, token, conversationId, action) {
  if (action !== 'accept' && action !== 'decline') throw new Error('Action inconnue');
  await call(hubUrl, token, 'POST', `/groups/${checkId(conversationId)}/invite`, { action });
}

/** Pictogramme et couleur du groupe : `{ icon?, color? }`, null pour revenir a l'initiale. */
async function groupLook(hubUrl, token, conversationId, look = {}) {
  const body = {};
  if (look.icon !== undefined) body.icon = look.icon === null ? null : String(look.icon).slice(0, 80);
  if (look.color !== undefined) {
    if (look.color !== null && !/^#[0-9a-f]{6}$/i.test(String(look.color))) throw new Error('Couleur invalide');
    body.color = look.color === null ? null : String(look.color).toLowerCase();
  }
  return cleanLogo(await call(hubUrl, token, 'PATCH', `/groups/${checkId(conversationId)}/logo`, body));
}

/** Image comme logo du groupe : recadree et reencodee par le HUB. */
async function groupLogo(hubUrl, token, conversationId, data) {
  const { buf, ext } = checkImage(data);
  if (buf.length > 4 * 1024 * 1024) throw new Error('Image trop lourde (4 Mo au plus)');
  return cleanLogo(await call(hubUrl, token, 'POST', `/groups/${checkId(conversationId)}/logo`, undefined, { type: IMAGE_TYPES[ext], data: buf }));
}

async function groupLeave(hubUrl, token, conversationId) {
  await call(hubUrl, token, 'DELETE', `/groups/${checkId(conversationId)}/members`);
}

module.exports = {
  snapshot, search, suggestions, request, respond, cancel, remove, presence,
  chatPoll, chatOpen, chatHistory, chatSend, groupCreate, groupRename, groupInvite, groupLeave,
  chatPost, chatImages, chatEdit, chatDelete, chatReact, chatTyping, chatLink,
  checkImage, groupRespond, groupLook, groupLogo, profileImage, chatForward, playerCard,
};
