'use strict';

/**
 * Page Amis du launcher, autonome : elle ne depend ni d'app.js ni de
 * index.html. Elle se construit dans le conteneur qu'on lui donne :
 *
 *   hubAmis.mount(document.querySelector('#vue-amis'));
 *   hubAmis.open();   // affiche et sonde le HUB
 *   hubAmis.close();  // masque ; la messagerie continue de sonder toutes les 20 s
 *
 * Messagerie : sondage toutes les 2 s quand une conversation est sous les
 * yeux, 20 s sinon (page fermee comprise, pour les non lus et les
 * notifications). A chaque changement de ce qui attend le joueur, l'evenement
 * « hub-amis:non-lus » part sur window : `detail.total` (messages non lus),
 * `demandes` (demandes d'ami recues), `invitations` (groupes), `groupes`
 * (groupes rejoints sans les avoir ouverts).
 *
 * Tout ce qui vient du reseau passe par esc() avant d'entrer dans le HTML.
 * La politique de securite interdit les attributs style : rien de tel ici.
 * La visionneuse d'images est un calque dans <body>.
 */
(function () {
  const api = window.launcher;
  const POLL_MS = 20 * 1000;
  /** Page fermee : les demandes d'ami arrivent quand meme jusqu'a la pastille. */
  const SNAP_LENT_MS = 60 * 1000;
  /** Groupes deja vus par compte : un groupe absent de la liste est un ajout recent. */
  const CLE_GROUPES = 'hub.amis.groupesVus';
  const CHAT_VIF_MS = 2 * 1000;
  const CHAT_LENT_MS = 20 * 1000;
  const MAX_TEXTE = 1000;
  const MAX_MEMBRES = 20;
  const MAX_PIECES = 10;
  const MAX_PIECE = 40 * 1024 * 1024;
  const MAX_PAR_MESSAGE = 4;
  /** Deux captures a moins de 30 min d'ecart : meme session de jeu. */
  const SESSION_MS = 30 * 60 * 1000;
  const FRAPPE_MS = 4000;
  const TYPES_IMAGE = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🔥', '🎉', '👀', '✅', '❌', '🙏', '💯', '🤔', '👏', '😡', '👎'];
  /** Reactions rapides tant que le joueur n'a pas ses habitudes. */
  const REACS_DEFAUT = ['👍', '❤️', '😂'];
  const CLE_REACS = 'hub-amis:reactions';
  const MAX_TRANSFERT = 5;

  /** Pictogrammes des barres d'outils, traits fins sur une grille de 24. */
  const PICTOS = {
    emoji: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><path d="M9 9.5h.01M15 9.5h.01"/>',
    repondre: '<path d="M10 7 5 12l5 5"/><path d="M5 12h9a5 5 0 0 1 5 5v1"/>',
    transferer: '<path d="M14 7l5 5-5 5"/><path d="M19 12h-9a5 5 0 0 0-5 5v1"/>',
    plus: '<circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none"/>',
    copier: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>',
    modifier: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
    supprimer: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
    message: '<path d="M4 5h16v11H9l-5 4z"/>',
    ajouter: '<circle cx="9" cy="8" r="4"/><path d="M2 20c0-3.5 3-6 7-6s7 2.5 7 6"/><path d="M19 8v6M16 11h6"/>',
    retirer: '<circle cx="9" cy="8" r="4"/><path d="M2 20c0-3.5 3-6 7-6s7 2.5 7 6"/><path d="M16 11h6"/>',
    attente: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };
  const picto = (cle) => `<svg class="amis-picto" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PICTOS[cle] || ''}</svg>`;

  /** Les trois reactions les plus utilisees par le joueur, completees par les classiques. */
  function reacsFavorites() {
    let n = {};
    try {
      n = JSON.parse(localStorage.getItem(CLE_REACS) || '{}') || {};
    } catch {
      n = {};
    }
    const top = Object.entries(n)
      .filter(([e, c]) => typeof e === 'string' && e.length <= 32 && Number(c) > 0)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .map(([e]) => e);
    return [...new Set([...top, ...REACS_DEFAUT])].slice(0, 3);
  }

  function compterReac(e) {
    try {
      const n = JSON.parse(localStorage.getItem(CLE_REACS) || '{}') || {};
      n[e] = (Number(n[e]) || 0) + 1;
      localStorage.setItem(CLE_REACS, JSON.stringify(n));
    } catch {
      // Stockage indisponible : les reactions par defaut suffisent.
    }
  }

  const STATUTS = {
    online: 'En ligne',
    away: 'Absent',
    dnd: 'Ne pas déranger',
    invisible: 'Invisible',
    offline: 'Hors ligne',
  };
  const CHOIX = ['online', 'away', 'dnd', 'invisible'];
  const REGLAGES = {
    friendRequests: { titre: 'Demandes d’amis', choix: [['everyone', 'Tout le monde'], ['fof', 'Amis d’amis'], ['nobody', 'Personne']], defaut: 'everyone' },
    groupInvites: { titre: 'Invitations de groupe', choix: [['ask', 'Me demander'], ['friends', 'Accepter mes amis'], ['nobody', 'Tout refuser']], defaut: 'ask' },
  };

  /** Couleurs proposees pour le logo d'un groupe ; le selecteur libre complete. */
  const PALETTE = ['#e05c5c', '#e8833a', '#e0a32e', '#cbbf3a', '#6fb287', '#2fa58c', '#3aa5c9', '#4f7fe0', '#7a6be0', '#a76bd1', '#d16ba5', '#6b7280'];

  /**
   * Pictogrammes des logos de groupe, dessines a la main sur une grille de 24.
   * Les cles sont les memes que la liste fermee du HUB (friendsLogos.ts).
   */
  const ICONES = {
    epee: '<path d="M20 4 9 15"/><path d="M20 4h-4M20 4v4"/><path d="M6.5 12.5l5 5"/><path d="M8 16l-4 4"/>',
    bouclier: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
    couronne: '<path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z"/>',
    arbre: '<path d="M12 3l6 8h-3l4 5H5l4-5H6z"/><path d="M12 16v5"/>',
    flamme: '<path d="M12 3c1 4 6 6 6 11a6 6 0 0 1-12 0c0-3 2-4 2-7 2 1 3 3 3 5 1-2 1-6 1-9z"/>',
    etoile: '<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>',
    crane: '<path d="M12 3a8 8 0 0 0-8 8c0 3 1.5 4.5 3 5.5V20h10v-3.5c1.5-1 3-2.5 3-5.5a8 8 0 0 0-8-8z"/><circle cx="9" cy="11" r="1.5"/><circle cx="15" cy="11" r="1.5"/><path d="M10 20v-2M14 20v-2"/>',
    ancre: '<circle cx="12" cy="5" r="2"/><path d="M12 7v14"/><path d="M8 11h8"/><path d="M4 14a8 8 0 0 0 16 0"/>',
    pioche: '<path d="M3 9c5-5 13-5 18 0"/><path d="M12 5.5 7 21"/>',
    coeur: '<path d="M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.5-7 10-7 10z"/>',
    lune: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
    eclair: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    soleil: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    montagne: '<path d="M2 20 9 7l4 7 3-4 6 10z"/>',
    goutte: '<path d="M12 3s6 7 6 11a6 6 0 0 1-12 0c0-4 6-11 6-11z"/>',
    feuille: '<path d="M5 19C5 10 10 5 20 4c-1 10-6 15-15 15z"/><path d="M5 19 13 11"/>',
    cle: '<circle cx="7.5" cy="15.5" r="3.5"/><path d="M10 13 20 3"/><path d="M16 7l3 3M14 9l2 2"/>',
    chateau: '<path d="M4 21V9h3V6h2v3h2V6h2v3h2V6h2v3h3v12z"/><path d="M10 21v-5h4v5"/>',
    drapeau: '<path d="M5 21V4"/><path d="M5 4h12l-2 4 2 4H5"/>',
    diamant: '<path d="M6 4h12l4 6-10 11L2 10z"/><path d="M2 10h20M9 4l3 17 3-17"/>',
    oeil: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    hache: '<path d="M14 4 4 20"/><path d="M12 7c3-1 6 0 8 3-2 2-5 3-8 2z"/>',
    arc: '<path d="M6 3c8 3 8 15 0 18"/><path d="M6 3v18"/><path d="M4 12h16M17 9l3 3-3 3"/>',
    livre: '<path d="M4 5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/><path d="M8 7h8"/>',
    potion: '<path d="M10 3h4M10 3v5L5 17a3 3 0 0 0 2.7 4h8.6A3 3 0 0 0 19 17l-5-9V3"/><path d="M7 14h10"/>',
    poisson: '<path d="M3 12c3-5 9-6 14-2l4-3v10l-4-3c-5 4-11 3-14-2z"/><circle cx="8" cy="11" r="1"/>',
    patte: '<circle cx="7" cy="9" r="1.8"/><circle cx="11" cy="6" r="1.8"/><circle cx="15" cy="6.5" r="1.8"/><circle cx="18" cy="10" r="1.8"/><path d="M8 17c0-3 2-5 4.5-5S17 14 17 17c0 2-2 3-4.5 2.5C10 20 8 19 8 17z"/>',
    de: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="9" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="15" cy="15" r="1"/>',
    note: '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
    rouage: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
    tente: '<path d="M12 3 2 21h20z"/><path d="M9 21l3-7 3 7"/>',
  };

  const svgIcone = (cle) => (ICONES[cle]
    ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONES[cle]}</svg>`
    : '');

  /** Encre lisible sur une couleur : sombre sur les teintes claires, claire sinon. */
  function encre(hex) {
    const v = /^#[0-9a-f]{6}$/i.test(hex || '') ? hex.slice(1) : null;
    if (!v) return 'clair';
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.45 ? 'sombre' : 'clair';
  }

  /** Logo d'un groupe : image, pictogramme sur sa couleur, ou initiale. */
  function logoGroupe(g, cls = '') {
    const l = g?.logo || {};
    const img = https(l.image);
    if (img) return `<img class="amis-av amis-logo ${cls}" src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`;
    const couleur = /^#[0-9a-f]{6}$/i.test(l.color || '') ? l.color : null;
    const dedans = svgIcone(l.icon) || esc(String(g?.name || '?').trim().charAt(0).toUpperCase() || '?');
    return `<span class="amis-av amis-logo${couleur ? ` amis-logo-${encre(couleur)}` : ''} ${cls}"${couleur ? ` data-st="--logo:${couleur}"` : ''}>${dedans}</span>`;
  }

  const chatVide = (cle = null, convId = null) => ({
    cle,
    convId,
    messages: [],
    users: {},
    cursor: null,
    rev: null,
    more: false,
    charge: false,
    historique: false,
    pending: [],
    sig: '',
    v: 0,
    reads: {},
    typing: [],
    reponse: null,
    edition: null,
    reagir: null,
    // Message dont le menu « … » est ouvert.
    menu: null,
    supprimer: null,
    pieces: [],
    captures: null,
    frappe: 0,
  });

  const state = {
    root: null,
    open: false,
    timer: null,
    snap: null,
    error: null,
    tab: 'amis',
    filter: '',
    // Panneau de droite : 'ami' (state.selected), 'groupe' (state.groupe), 'creer' ou null.
    vue: null,
    selected: null,
    groupe: null,
    suggestions: null,
    results: null,
    query: '',
    busy: new Set(),
    confirmRemove: null,
    confirmLeave: null,
    menu: false,
    inviter: false,
    membres: false,
    renommer: false,
    logoBrouillon: null,
    convs: null,
    nonLus: undefined,
    chat: chatVide(),
    brouillons: new Map(),
    creation: { nom: '', filtre: '', ids: new Set() },
    liens: new Map(),
    liensV: 0,
    maPartie: null,
    invites: [],
    // Groupes ou le joueur a ete ajoute sans les avoir encore ouverts.
    nouveaux: new Set(),
    etat: '',
    reglages: false,
    // Bio et banniere d'un ami, repliables depuis l'en-tete.
    profil: true,
  };

  /* -------------------------------------------------------------- outils */

  const esc = (v) =>
    String(v ?? '').replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[c]);

  const https = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : null);

  /** Avatar : https seulement (deja filtre par le processus principal), sinon une initiale. */
  function avatar(u, cls = '') {
    if (u && u.logo !== undefined) return logoGroupe(u, cls);
    const src = u && https(u.avatar);
    if (src) return `<img class="amis-av ${cls}" src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`;
    const initiale = String(u?.name || '?').trim().charAt(0).toUpperCase() || '?';
    return `<span class="amis-av amis-av-vide ${cls}">${esc(initiale)}</span>`;
  }

  const COULEURS_BADGE = ['gris', 'argent', 'ardoise', 'or', 'emeraude', 'azur', 'rubis', 'amethyste'];

  /**
   * Badge du joueur a cote de son nom (couleurs de to.css). Le HUB n'envoie que
   * le libelle d'un role Discord que le joueur porte encore : rien a verifier ici.
   */
  function insigne(u, cls = '') {
    const t = u && typeof u.badge === 'string' ? u.badge.trim() : '';
    if (!t) return '';
    const c = COULEURS_BADGE.includes(u.badgeColor) ? u.badgeColor : 'gris';
    return ` <span class="cp-badge b-${c} amis-insigne ${cls}">${esc(t.slice(0, 24))}</span>`;
  }

  /** Banniere posee par le CSSOM (la politique de la page refuse les attributs style). */
  function poserBanniere(el, url) {
    if (!el) return;
    const u = https(url);
    // Seuls des caracteres d'URL ordinaires entrent dans url(...).
    if (u && /^https:\/\/[A-Za-z0-9.:\-]+\/[A-Za-z0-9._~\-\/%?=&]*$/.test(u)) el.style.setProperty('background-image', `url("${u}")`);
    else el.style.removeProperty('background-image');
  }

  /** Message lisible d'une erreur IPC : Electron prefixe « Error invoking remote method ». */
  const message = (err) =>
    String(err?.message || err || 'Erreur inconnue').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

  function duree(depuis) {
    const ms = Date.now() - new Date(depuis).getTime();
    if (!Number.isFinite(ms) || ms < 0) return '';
    const min = Math.floor(ms / 60000);
    if (min < 1) return 'moins d’une minute';
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    if (h < 24) return `${h} h ${String(min % 60).padStart(2, '0')}`;
    const j = Math.floor(h / 24);
    return `${j} jour${j > 1 ? 's' : ''}`;
  }

  const date = (d) => {
    const t = new Date(d);
    return Number.isNaN(t.getTime()) ? '' : t.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
  };

  const heure = (d) => {
    const t = new Date(d);
    return Number.isNaN(t.getTime()) ? '' : t.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  };

  const complet = (d) => {
    const t = new Date(d);
    return Number.isNaN(t.getTime()) ? '' : t.toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short' });
  };

  /** Separateur de jour : Aujourd'hui, Hier, ou la date. */
  function jour(d) {
    const t = new Date(d);
    if (Number.isNaN(t.getTime())) return '';
    const auj = new Date();
    const debut = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const ecart = Math.round((debut(auj) - debut(t)) / 86400000);
    if (ecart === 0) return "Aujourd'hui";
    if (ecart === 1) return 'Hier';
    return date(t);
  }

  const statutDe = (f) => (f && STATUTS[f.status] ? f.status : 'offline');

  /** Ligne courte sous le nom d'un ami dans la liste. */
  function resume(f) {
    if (f.playing) return f.playing.name ? `Joue à ${f.playing.name}` : 'En jeu';
    if (f.status !== 'offline') return f.customStatus || STATUTS[f.status];
    return 'Hors ligne';
  }

  const moiId = () => state.snap?.me?.id || null;
  const sousLesYeux = () => state.open && document.visibilityState === 'visible';
  const attentif = () => sousLesYeux() && document.hasFocus();

  /* ------------------------------------------------------ mise en forme */

  const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

  /** Ponctuation finale d'une phrase : hors du lien, sauf parenthese ouverte dans l'adresse. */
  function nettoyerUrl(u) {
    let url = u;
    while (/[.,;:!?'"\]]$/.test(url) || (url.endsWith(')') && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length)) {
      url = url.slice(0, -1);
    }
    return url;
  }

  function liensDe(texte) {
    const out = [];
    for (const m of String(texte || '').matchAll(URL_RE)) {
      const u = nettoyerUrl(m[0]);
      if (!out.includes(u)) out.push(u);
    }
    return out;
  }

  /** Gras, italique, souligne, barre, sur du texte DEJA echappe : les balises ne viennent que d'ici. */
  const accents = (h) => h
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<b>$1</b>')
    .replace(/__(?=\S)([\s\S]*?\S)__/g, '<u>$1</u>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<s>$1</s>')
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?![*\w])/g, '$1<i>$2</i>')
    .replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?![_\w])/g, '$1<i>$2</i>');

  function enLigne(s) {
    let html = '';
    let i = 0;
    for (const m of s.matchAll(URL_RE)) {
      const url = nettoyerUrl(m[0]);
      html += accents(esc(s.slice(i, m.index)));
      html += `<a class="amis-url" data-act="lien" data-url="${esc(url)}" title="${esc(url)}">${esc(url)}</a>`;
      i = m.index + url.length;
    }
    return html + accents(esc(s.slice(i)));
  }

  /** Texte d'un message : blocs de code, code en ligne, liens, puis accents. */
  function enForme(texte) {
    return String(texte || '').split(/(```[\s\S]*?```)/g).map((bloc) => {
      if (bloc.length >= 6 && bloc.startsWith('```') && bloc.endsWith('```')) {
        const dedans = bloc.slice(3, -3).replace(/^[a-z0-9+#-]{1,20}\n/i, '').replace(/^\n|\n$/g, '');
        return `<pre class="amis-code">${esc(dedans)}</pre>`;
      }
      return bloc.split(/(`[^`\n]+`)/g).map((p) => (p.length > 2 && p.startsWith('`') && p.endsWith('`')
        ? `<code>${esc(p.slice(1, -1))}</code>`
        : enLigne(p))).join('');
    }).join('');
  }

  /* ------------------------------------------------------------- donnees */

  async function charger() {
    const avant = state.snap;
    try {
      state.snap = await api.friendsSnapshot();
      state.error = null;
    } catch (err) {
      state.error = message(err);
    }
    if (avant && state.snap !== avant) signalerAmis(avant, state.snap);
    if (state.selected && !trouverAmi(state.selected)) {
      state.selected = null;
      if (state.vue === 'ami') choisir(null, null);
    }
    // Le sondage de la messagerie a pu passer avant le premier instantane, sans savoir qui est le joueur.
    reperGroupes(true);
    publierEtat();
    if (state.open) rendre();
  }

  /** Demande recue, demande acceptee : rien ne les montrait hors de l'onglet Demandes. */
  function signalerAmis(avant, apres) {
    if (typeof window.notifier !== 'function') return;
    const connues = new Set(avant.incoming.map((r) => r.id));
    const surDemandes = attentif() && state.tab === 'demandes';
    for (const r of apres.incoming) {
      if (connues.has(r.id) || surDemandes) continue;
      window.notifier('amis', 'Demande d’ami', `${r.user?.name || 'Un joueur'} veut t’ajouter en ami.`);
    }
    const amis = new Set(apres.friends.map((f) => f.id));
    const encore = new Set(apres.outgoing.map((r) => r.id));
    for (const r of avant.outgoing) {
      if (encore.has(r.id) || !r.user || !amis.has(r.user.id)) continue;
      window.notifier('amis', 'Demande acceptée', `${r.user.name || 'Ce joueur'} a accepté ta demande d’ami.`);
    }
  }

  /* --------------------------------------------------------- pastilles */

  function groupesVus(moi) {
    try {
      const t = JSON.parse(localStorage.getItem(CLE_GROUPES) || '{}') || {};
      return Array.isArray(t[moi]) ? t[moi] : null;
    } catch {
      return null;
    }
  }

  function retenirGroupes(moi, ids) {
    try {
      const t = JSON.parse(localStorage.getItem(CLE_GROUPES) || '{}') || {};
      t[moi] = [...new Set(ids)].slice(-200);
      localStorage.setItem(CLE_GROUPES, JSON.stringify(t));
    } catch { /* stockage plein ou refuse : la pastille ne survivra pas au redemarrage */ }
  }

  /**
   * Ajout direct a un groupe (reglage « mes amis » de l'invite) : le HUB ne
   * compte pas l'evenement comme non lu. Un groupe inconnu de la liste
   * retenue devient donc « nouveau » jusqu'a son ouverture.
   */
  function reperGroupes(premier) {
    const moi = moiId();
    if (!moi || state.convs === null) return;
    const ids = groupes().map((c) => c.id);
    const vus = groupesVus(moi);
    if (vus === null) {
      // Premiere fois sur ce poste : tout ce qui existe deja est connu.
      retenirGroupes(moi, ids);
      return;
    }
    const connus = new Set(vus);
    for (const c of groupes()) {
      if (connus.has(c.id) || state.nouveaux.has(c.id)) continue;
      // Cree par le joueur, ou invitation qu'il vient d'accepter : il le sait deja.
      if (c.ownerId === moi || state.busy.has('creer') || (state.vue === 'groupe' && state.groupe === c.id)) {
        connus.add(c.id);
        continue;
      }
      state.nouveaux.add(c.id);
      const l = c.last;
      if (!premier && typeof window.notifier === 'function') {
        const par = l && l.kind === 'join' && l.targetId === moi && l.authorId && l.authorId !== moi ? joueur(l.authorId).name : null;
        window.notifier('amis', c.name || 'Groupe', par ? `${par} t’a ajouté au groupe.` : 'Tu as été ajouté au groupe.');
      }
    }
    for (const id of [...state.nouveaux]) if (!ids.includes(id)) state.nouveaux.delete(id);
    retenirGroupes(moi, ids.filter((id) => connus.has(id) && !state.nouveaux.has(id)));
  }

  /** Groupe ouvert : il n'est plus nouveau. */
  function groupeVu(id) {
    const moi = moiId();
    state.nouveaux.delete(id);
    if (!moi) return;
    // Sans liste retenue, reperGroupes l'amorcera avec tous les groupes : rien a ecrire ici.
    const vus = groupesVus(moi);
    if (vus && !vus.includes(id)) retenirGroupes(moi, [...vus, id]);
  }

  /**
   * Ce qui attend le joueur, pour la pastille de la barre laterale.
   * `total` reste le nombre de messages non lus, comme avant.
   */
  function publierEtat() {
    const detail = {
      total: Number(state.nonLus) || 0,
      messages: Number(state.nonLus) || 0,
      demandes: state.snap ? state.snap.incoming.length : 0,
      invitations: state.invites.length,
      groupes: state.nouveaux.size,
    };
    const cle = JSON.stringify(detail);
    if (cle === state.etat) return;
    state.etat = cle;
    window.dispatchEvent(new CustomEvent('hub-amis:non-lus', { detail }));
  }

  async function chargerSuggestions() {
    try {
      state.suggestions = await api.friendsSuggestions();
    } catch {
      state.suggestions = [];
    }
    if (state.tab === 'suggestions') rendre();
  }

  async function chargerPartie() {
    let p = null;
    try {
      p = await api.chatMyGame();
    } catch {
      p = null;
    }
    const avant = state.maPartie?.id || null;
    state.maPartie = p && p.id ? p : null;
    if ((state.maPartie?.id || null) !== avant) rendreSaisieOutils();
  }

  const trouverAmi = (id) => state.snap?.friends.find((f) => f.id === id) || null;
  const groupes = () => (state.convs || []).filter((c) => c.kind === 'group');
  const directDe = (friendId) => (state.convs || []).find((c) => c.kind === 'direct' && c.friendId === friendId) || null;
  const trouverConv = (id) => (state.convs || []).find((c) => c.id === id) || null;

  /** Action sur le HUB : bouton occupe, puis nouvel instantane. */
  async function agir(cle, fn) {
    if (state.busy.has(cle)) return;
    state.busy.add(cle);
    rendre();
    try {
      await fn();
      state.error = null;
    } catch (err) {
      state.error = message(err);
    } finally {
      state.busy.delete(cle);
    }
    await charger();
  }

  let rechercheEnCours = 0;
  let rechercheTimer = null;
  function rechercher(q) {
    state.query = q;
    clearTimeout(rechercheTimer);
    if (q.trim().length < 2) {
      state.results = null;
      rendreResultats();
      return;
    }
    rechercheTimer = setTimeout(async () => {
      const n = ++rechercheEnCours;
      try {
        const res = await api.friendsSearch(q);
        if (n === rechercheEnCours) state.results = res;
      } catch (err) {
        if (n === rechercheEnCours) state.results = { error: message(err) };
      }
      rendreResultats();
    }, 300);
  }

  /* ---------------------------------------------------------- messagerie */

  /** Choix du panneau de droite. La conversation repart de zero a chaque changement. */
  function choisir(vue, id) {
    state.vue = vue;
    if (vue === 'ami') state.selected = id;
    if (vue === 'groupe') {
      state.groupe = id;
      if (id) groupeVu(id);
    }
    state.confirmRemove = null;
    state.confirmLeave = null;
    state.inviter = false;
    state.membres = false;
    state.renommer = false;
    const cle = vue === 'ami' ? `a:${id}` : vue === 'groupe' ? `g:${id}` : null;
    if (state.chat.cle !== cle) {
      const convId = vue === 'ami' ? directDe(id)?.id || null : vue === 'groupe' ? id : null;
      state.chat = chatVide(cle, convId);
    }
    rendre();
    // Une conversation s'ouvre pour ecrire : la saisie est prete, a la souris comme au clavier.
    if (cle) zone('fiche').querySelector('[data-champ="message"]')?.focus({ preventScroll: true });
    if (state.chat.convId) sonderChat();
    if (cle) chargerPartie();
  }

  let chatEnCours = false;
  let chatRelance = false;
  let chatTimer = null;

  const delaiChat = () => (sousLesYeux() && state.chat.convId ? CHAT_VIF_MS : CHAT_LENT_MS);

  async function sonderChat() {
    clearTimeout(chatTimer);
    if (chatEnCours) {
      chatRelance = true;
      return;
    }
    chatEnCours = true;
    const chat = state.chat;
    const open = chat.convId && sousLesYeux() ? chat.convId : null;
    try {
      const r = await api.chatSync({ open, since: open ? chat.cursor : null, rev: open ? chat.rev : null });
      appliquer(r, chat);
    } catch {
      // Sans compte du HUB ou HUB injoignable : la page Amis affiche deja l'erreur.
    } finally {
      chatEnCours = false;
      const d = chatRelance ? 0 : delaiChat();
      chatRelance = false;
      chatTimer = setTimeout(sonderChat, d);
    }
  }

  /** Fusionne des messages par identifiant, dans l'ordre. */
  function fusionner(liste, ajout) {
    const par = new Map(liste.map((m) => [m.id, m]));
    for (const m of ajout) if (m && Number.isInteger(m.id)) par.set(m.id, m);
    return [...par.values()].sort((a, b) => a.id - b.id);
  }

  function appliquer(r, chat) {
    const avant = new Map((state.convs || []).map((c) => [c.id, c.unread]));
    const premier = state.convs === null;
    const invitesAvant = new Set(state.invites.map((i) => i.id));
    state.convs = Array.isArray(r.conversations) ? r.conversations : [];
    state.invites = Array.isArray(r.invites) ? r.invites : [];
    if (!premier && typeof window.notifier === 'function' && !(attentif() && state.tab === 'demandes')) {
      for (const i of state.invites) {
        if (invitesAvant.has(i.id)) continue;
        window.notifier('amis', i.name || 'Groupe', `${i.by?.name || 'Un ami'} t’invite dans le groupe.`);
      }
    }
    reperGroupes(premier);

    // Conversation ouverte : seulement si le joueur n'a pas change de cible entre temps.
    let neufsDautrui = [];
    let ecritAvant = '';
    if (r.open && chat === state.chat && r.open.id === chat.convId) {
      const recus = Array.isArray(r.open.messages) ? r.open.messages : [];
      const retouches = Array.isArray(r.open.changed) ? r.open.changed : [];
      const connus = new Set(chat.messages.map((m) => m.id));
      neufsDautrui = recus.filter((m) => chat.charge && !connus.has(m.id) && m.kind === 'text' && m.authorId !== moiId());
      if (recus.length || retouches.length) chat.v++;
      chat.messages = fusionner(chat.messages, [...recus, ...retouches]);
      Object.assign(chat.users, r.open.users || {});
      const max = recus.reduce((n, m) => Math.max(n, m.id), chat.cursor ?? 0);
      if (!chat.charge) chat.more = Boolean(r.open.more);
      chat.cursor = max;
      chat.charge = true;
      if (Number.isInteger(r.open.rev)) chat.rev = r.open.rev;
      const reads = r.open.reads && typeof r.open.reads === 'object' ? r.open.reads : {};
      if (JSON.stringify(reads) !== JSON.stringify(chat.reads)) {
        chat.reads = reads;
        chat.v++;
      }
      ecritAvant = chat.typing.join(',');
      chat.typing = Array.isArray(r.open.typing) ? r.open.typing : [];
    }

    // Un ami vient d'ecrire pour la premiere fois : la conversation affichee s'y accroche.
    if (state.vue === 'ami' && !chat.convId && chat === state.chat) {
      const c = directDe(state.selected);
      if (c) {
        chat.convId = c.id;
        chatRelance = true;
      }
    }
    // Groupe quitte ou disparu.
    if (state.vue === 'groupe' && !premier && !trouverConv(state.groupe) && !state.busy.has('creer')) {
      choisir(null, null);
    }

    notifier(avant, premier, neufsDautrui);

    state.nonLus = Number(r.unread) || 0;
    publierEtat();

    if (state.root && state.open) {
      rendreOnglets();
      rendreListe();
      rendreFiche();
      if (ecritAvant !== state.chat.typing.join(',')) rendreEcrit();
    }
  }

  /** Apercu court d'un message, pour les notifications et la liste des groupes. */
  function resumeMessage(l) {
    if (!l) return '';
    if (l.deleted) return 'Message supprimé';
    if (l.text) return String(l.text);
    if (l.images) return l.images > 1 ? `${l.images} images` : 'Image';
    if (l.card) return 'Invitation en partie';
    return '';
  }

  /** Notification quand le joueur ne regarde pas : nouveaux non lus, ou message recu fenetre en arriere-plan. */
  function notifier(avant, premier, neufsOuverts) {
    if (premier || typeof window.notifier !== 'function') return;
    for (const c of state.convs) {
      if (!(c.unread > (avant.get(c.id) ?? 0)) || attentif()) continue;
      if (!c.last || c.last.kind !== 'text') continue;
      window.notifier('amis', titreConv(c), resumeMessage(c.last));
    }
    if (neufsOuverts.length && !attentif()) {
      const c = trouverConv(state.chat.convId);
      const m = neufsOuverts[neufsOuverts.length - 1];
      window.notifier('amis', c ? titreConv(c) : 'Message', resumeMessage({ ...m, images: m.images?.length || 0 }));
    }
  }

  function titreConv(c) {
    if (c.kind === 'group') return c.name || 'Groupe';
    return c.with?.name || trouverAmi(c.friendId)?.name || 'Message';
  }

  /** Joueur connu par son identifiant : moi, amis, membres, auteurs deja recus. */
  function joueur(id) {
    if (!id) return { name: 'Ancien membre' };
    if (id === moiId()) return state.snap.me;
    const f = trouverAmi(id);
    if (f) return f;
    if (state.chat.users[id]) return state.chat.users[id];
    for (const c of state.convs || []) {
      if (c.kind === 'direct' && c.friendId === id && c.with) return c.with;
      const m = c.members?.find((x) => x && x.id === id);
      if (m) return m;
    }
    return { name: 'Ancien membre' };
  }

  const trouverMessage = (id) => state.chat.messages.find((m) => m.id === id) || null;

  /** Recu du HUB apres un envoi ou une modification : `{ message, users }`. */
  function integrer(chat, r) {
    if (!r || !r.message) return;
    chat.messages = fusionner(chat.messages, [r.message]);
    Object.assign(chat.users, r.users || {});
    chat.v++;
  }

  /**
   * Envoi : texte, images (collees, deposees, jointes ou captures), citation,
   * invitation en partie. Un message en attente s'affiche aussitot.
   */
  async function envoyer(envoi) {
    const chat = state.chat;
    const texte = String(envoi.texte || '').trim();
    const pieces = envoi.pieces || [];
    if ((!texte && !pieces.length && !envoi.partie) || !chat.cle) return;
    const p = { tmp: `${Date.now()}-${Math.random()}`, envoi, text: texte, images: pieces.length, partie: envoi.partie || null, etat: 'envoi' };
    chat.pending.push(p);
    rendreFil(true);
    try {
      if (!chat.convId) {
        chat.convId = await api.chatOpen(state.selected);
      }
      const payload = { text: texte, replyTo: envoi.reponse || undefined };
      if (pieces.length) {
        const items = pieces.map((x) => (x.screenshot ? { screenshot: x.screenshot } : { data: x.data }));
        const res = await api.chatImages(chat.convId, items, payload);
        for (const r of res || []) integrer(chat, r);
      } else {
        integrer(chat, await api.chatPost(chat.convId, { ...payload, game: envoi.partie || undefined }));
      }
      chat.pending = chat.pending.filter((x) => x !== p);
      chat.charge = true;
    } catch (err) {
      p.etat = 'echec';
      p.erreur = message(err);
    }
    if (chat === state.chat) rendreFil(true);
    if (chat === state.chat) sonderChat();
  }

  async function remonter() {
    const chat = state.chat;
    if (!chat.convId || !chat.more || chat.historique || !chat.messages.length) return;
    chat.historique = true;
    try {
      const r = await api.chatOlder(chat.convId, chat.messages[0].id);
      chat.messages = fusionner(chat.messages, r.messages || []);
      Object.assign(chat.users, r.users || {});
      chat.more = Boolean(r.more);
      chat.v++;
    } catch {
      chat.more = false;
    }
    chat.historique = false;
    if (chat === state.chat) rendreFil(false, true);
  }

  async function modifier(id, texte) {
    const chat = state.chat;
    const m = trouverMessage(id);
    if (!m || !chat.convId) return;
    const ancien = m.text;
    m.text = texte;
    m.editedAt = new Date().toISOString();
    chat.v++;
    rendreFil();
    try {
      integrer(chat, await api.chatEdit(chat.convId, id, texte));
    } catch (err) {
      m.text = ancien;
      chat.v++;
      state.error = message(err);
      rendreErreur();
    }
    if (chat === state.chat) rendreFil();
  }

  async function supprimer(id) {
    const chat = state.chat;
    const m = trouverMessage(id);
    if (!m || !chat.convId) return;
    try {
      await api.chatDelete(chat.convId, id);
      Object.assign(m, { deleted: true, text: null, images: [], card: null, reactions: [] });
      chat.v++;
    } catch (err) {
      state.error = message(err);
      rendreErreur();
    }
    if (chat === state.chat) rendreFil();
  }

  /** Reaction : bascule locale immediate, le HUB confirme au sondage suivant. */
  async function reagir(id, e) {
    const chat = state.chat;
    const m = trouverMessage(id);
    if (!m || !chat.convId) return;
    const reacs = Array.isArray(m.reactions) ? m.reactions : (m.reactions = []);
    const r = reacs.find((x) => x.e === e);
    const on = !(r && r.me);
    if (on) compterReac(e);
    if (r) {
      r.me = on;
      r.n += on ? 1 : -1;
      r.users = on ? [...(r.users || []), moiId()] : (r.users || []).filter((u) => u !== moiId());
      if (r.n <= 0) m.reactions = reacs.filter((x) => x !== r);
    } else {
      reacs.push({ e, n: 1, me: true, users: [moiId()] });
    }
    chat.v++;
    rendreFil();
    try {
      await api.chatReact(chat.convId, id, e, on);
    } catch (err) {
      state.error = message(err);
      rendreErreur();
    }
    if (chat === state.chat) sonderChat();
  }

  /* ------------------------------------------------------------- liens */

  let liensEnCours = 0;
  const liensFile = [];

  /** Cartes de liens : resolues par le HUB, deux a la fois, gardees pour la session. */
  function demanderLien(url) {
    if (state.liens.has(url)) return state.liens.get(url);
    const e = { etat: 'charge', info: null };
    state.liens.set(url, e);
    liensFile.push(url);
    pomperLiens();
    return e;
  }

  function pomperLiens() {
    while (liensEnCours < 2 && liensFile.length) {
      const url = liensFile.shift();
      liensEnCours++;
      api.chatLink(url)
        .then((info) => Object.assign(state.liens.get(url), { etat: 'ok', info }))
        .catch(() => Object.assign(state.liens.get(url), { etat: 'ok', info: { kind: 'none' } }))
        .finally(() => {
          liensEnCours--;
          state.liensV++;
          rendreFil();
          pomperLiens();
        });
    }
  }

  function ouvrirLien(url) {
    let u;
    try {
      u = new URL(String(url || ''));
    } catch {
      return;
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') api.openExternal(u.href);
  }

  const nombre = (n) => Number(n).toLocaleString('fr-FR');

  function carteLien(url) {
    const e = demanderLien(url);
    const i = e.info;
    if (!i || i.kind === 'none') return '';
    if (i.kind === 'discord') {
      if (i.invalid) return '<div class="amis-carte"><div class="amis-carte-txt"><small>Invitation Discord</small><b>Invitation expirée</b></div></div>';
      const ic = https(i.icon)
        ? `<img class="amis-carte-ic" src="${esc(i.icon)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
        : `<span class="amis-carte-ic amis-av-vide">${esc(String(i.name || '?').charAt(0).toUpperCase())}</span>`;
      const chiffres = [
        Number.isFinite(i.online) ? `<span class="amis-chiffre"><i class="amis-pastille amis-pastille-ligne" data-statut="online"></i>${esc(nombre(i.online))} en ligne</span>` : '',
        Number.isFinite(i.members) ? `<span class="amis-chiffre"><i class="amis-pastille amis-pastille-ligne" data-statut="offline"></i>${esc(nombre(i.members))} membres</span>` : '',
      ].filter(Boolean).join(' ');
      return `<div class="amis-carte">
        ${ic}
        <div class="amis-carte-txt"><small>Invitation Discord</small><b>${esc(i.name)}</b><span class="amis-carte-chiffres">${chiffres}</span></div>
        <button class="amis-btn amis-mini amis-plein" data-act="lien" data-url="${esc(`https://discord.gg/${i.code}`)}">Rejoindre</button>
      </div>`;
    }
    if (i.kind === 'page') {
      return `<div class="amis-carte amis-carte-page">
        <div class="amis-carte-txt">
          <small>${esc(i.site)}</small>
          <a class="amis-url" data-act="lien" data-url="${esc(url)}"><b>${esc(i.title)}</b></a>
          ${i.description ? `<span class="amis-carte-desc">${esc(i.description)}</span>` : ''}
        </div>
      </div>`;
    }
    return '';
  }

  /* --------------------------------------------------------------- rendu */

  function squelette() {
    state.root.classList.add('amis');
    state.root.innerHTML = `
      <header class="amis-tete">
        <h1 class="page-title">Amis</h1>
        <div class="amis-ajout">
          <input class="amis-champ" data-champ="ajout" type="search" aria-label="Ajouter un ami" maxlength="32" autocomplete="off" spellcheck="false"
                 placeholder="Pseudo Discord ou Minecraft à ajouter" />
          <div class="amis-resultats" data-zone="resultats" hidden></div>
        </div>
        <span class="amis-statut-choix" data-zone="reglages"></span>
        <button class="amis-btn amis-icone" data-act="actualiser" title="Actualiser" aria-label="Actualiser">&#x21bb;</button>
      </header>
      <div class="amis-erreur" data-zone="erreur" role="alert" hidden></div>
      <div class="amis-grille">
        <section class="amis-col">
          <nav class="amis-onglets" data-zone="onglets" aria-label="Listes"></nav>
          <div class="amis-col-pied" data-zone="col-pied" hidden></div>
          <input class="amis-champ amis-filtre" data-champ="filtre" type="search" placeholder="Filtrer" aria-label="Filtrer la liste" autocomplete="off" spellcheck="false" />
          <div class="amis-liste" data-zone="liste"></div>
          <div class="amis-moi" data-zone="moi"></div>
        </section>
        <section class="amis-col amis-fiche" data-zone="fiche" aria-label="Conversation"></section>
      </div>`;

    state.root.addEventListener('click', clic);
    state.root.addEventListener('input', saisie);
    state.root.addEventListener('change', changement);
    state.root.addEventListener('keydown', touche);
    state.root.addEventListener('paste', coller);
    state.root.addEventListener('dragover', survolDepot);
    state.root.addEventListener('dragleave', (e) => {
      if (e.target === zone('fiche') || !zone('fiche')?.contains(e.relatedTarget)) zone('fiche')?.classList.remove('amis-depot');
    });
    state.root.addEventListener('drop', deposer);
    state.root.addEventListener('focusout', (e) => {
      if (e.target.matches('[data-champ="statut"]')) enregistrerStatut(e.target.value);
    });
    // Le fil ne propage pas son defilement : on l'ecoute en capture pour charger l'historique.
    state.root.addEventListener('scroll', (e) => {
      if (!e.target.matches?.('[data-zone="fil"]')) return;
      // Le fil defile sous la carte de profil : elle ne suit pas, elle se ferme.
      fermerCarte();
      filEnBas = e.target.scrollHeight - e.target.scrollTop - e.target.clientHeight < 40;
      if (e.target.scrollTop < 40) remonter();
    }, true);
    // Une image qui finit de charger ne doit pas decoller le fil du bas.
    state.root.addEventListener('load', (e) => {
      const fil = e.target.tagName === 'IMG' ? e.target.closest('[data-zone="fil"]') : null;
      if (fil && filEnBas) fil.scrollTop = fil.scrollHeight;
    }, true);
    document.addEventListener('click', (e) => {
      // composedPath et non contains : le bouton clique a souvent deja ete remplace par le rendu.
      if (!state.root || e.composedPath().includes(state.root)) return;
      if (e.composedPath().some((n) => n.classList?.contains('amis-calque') || n.classList?.contains('amis-pcarte'))) return;
      fermerFlottants();
    });
  }

  let filEnBas = true;
  const zone = (nom) => state.root.querySelector(`[data-zone="${nom}"]`);

  /** Redessine tout en rendant sa place au clavier : la liste est relue sans cesse. */
  function rendre() {
    if (!state.root) return;
    const actif = document.activeElement;
    const cle = actif?.dataset?.act && state.root.contains(actif)
      ? actif.tagName.toLowerCase() + ['act', 'id', 'uid', 'tab', 'mode'].filter((k) => actif.dataset[k] !== undefined).map((k) => `[data-${k}="${CSS.escape(actif.dataset[k])}"]`).join('') : '';
    dessiner();
    if (cle && !state.root.contains(document.activeElement)) state.root.querySelector(cle)?.focus({ preventScroll: true });
  }

  function dessiner() {
    rendreMoi();
    rendreReglages();
    rendreErreur();
    rendreOnglets();
    rendreListe();
    rendreFiche();
  }

  function rendreMoi() {
    const me = state.snap?.me;
    const el = zone('moi');
    if (!me) {
      el.innerHTML = '';
      return;
    }
    // Saisie du statut en cours : on ne reconstruit pas le champ sous les doigts du joueur.
    const champ = el.querySelector('[data-champ="statut"]');
    if (champ && document.activeElement === champ) return;
    const mode = CHOIX.includes(me.mode) ? me.mode : 'online';
    el.innerHTML = `
      <span class="amis-av-cadre">${avatar(me, 'amis-av-moi')}<i class="amis-pastille" data-statut="${esc(mode)}"></i></span>
      <div class="amis-moi-txt">
        <b>${esc(me.name)}${insigne(me)}</b>
        <div class="amis-moi-ligne">
          <span class="amis-statut-choix">
            <button class="amis-btn amis-mini" data-act="menu-statut" aria-haspopup="true" aria-expanded="${state.menu}">
              <i class="amis-pastille amis-pastille-ligne" data-statut="${esc(mode)}"></i>${esc(STATUTS[mode])} &#x25BE;
            </button>
            <div class="amis-menu" data-zone="menu" ${state.menu ? '' : 'hidden'}>
              ${CHOIX.map((m) => `<button class="amis-menu-item${m === mode ? ' actif' : ''}" data-act="mode" data-mode="${m}">
                <i class="amis-pastille amis-pastille-ligne" data-statut="${m}"></i>${esc(STATUTS[m])}</button>`).join('')}
            </div>
          </span>
          <input class="amis-champ amis-statut" data-champ="statut" maxlength="80" autocomplete="off"
                 placeholder="Statut personnalisé" aria-label="Statut personnalisé" value="${esc(me.customStatus || '')}" />
        </div>
      </div>`;
  }

  /** Confidentialite : qui peut demander en ami, et comment entrent les invitations de groupe. */
  function rendreReglages() {
    const el = zone('reglages');
    if (!el) return;
    const p = state.snap?.me?.privacy || {};
    if (!state.snap?.me) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = `
      <button class="amis-btn amis-icone" data-act="reglages" title="Confidentialité" aria-label="Confidentialité"
        aria-haspopup="true" aria-expanded="${state.reglages}">&#x2699;</button>
      <div class="amis-menu amis-menu-droite amis-reglages" ${state.reglages ? '' : 'hidden'}>
        ${Object.entries(REGLAGES).map(([cle, r]) => {
    const v = p[cle] || r.defaut;
    return `<div class="amis-titre">${esc(r.titre)}</div>${r.choix.map(([val, label]) => `<button class="amis-menu-item${val === v ? ' actif' : ''}"
            data-act="reglage" data-cle="${cle}" data-val="${val}"${state.busy.has('reglage') ? ' disabled' : ''}>
            <i class="amis-radio${val === v ? ' on' : ''}"></i>${esc(label)}</button>`).join('')}`;
  }).join('')}
      </div>`;
  }

  function rendreErreur() {
    const el = zone('erreur');
    el.hidden = !state.error;
    // Reecrit seulement s'il change : un lecteur d'ecran le relirait a chaque passage.
    if (el.dataset.texte === (state.error || '')) return;
    el.dataset.texte = state.error || '';
    el.innerHTML = state.error ? `<span>${esc(state.error)}</span><button class="amis-btn" data-act="actualiser">Réessayer</button>` : '';
  }

  /** Pastilles : compteur rouge des non lus, compteur ambre des demandes, point des groupes rejoints. */
  const badge = (n, genre = 'messages') => (n > 0
    ? ` <span class="amis-badge" data-genre="${genre}" title="${esc(genre === 'demande' ? `${n} en attente` : `${n} non lu${n > 1 ? 's' : ''}`)}">${n > 99 ? '99+' : n}</span>`
    : '');
  const pointNouveau = (titre) => ` <i class="amis-point" title="${esc(titre)}" aria-label="${esc(titre)}"></i>`;

  function rendreOnglets() {
    const s = state.snap;
    const n = s ? s.friends.length : 0;
    const enLigne = s ? s.friends.filter((f) => f.status !== 'offline').length : 0;
    const recues = (s ? s.incoming.length : 0) + state.invites.length;
    const convs = state.convs || [];
    const nonLusAmis = convs.filter((c) => c.kind === 'direct').reduce((t, c) => t + (c.unread || 0), 0);
    const nonLusGroupes = convs.filter((c) => c.kind === 'group').reduce((t, c) => t + (c.unread || 0), 0);
    const onglet = (id, label, extra = '') =>
      `<button class="amis-onglet${state.tab === id ? ' actif' : ''}" data-act="onglet" data-tab="${id}" aria-pressed="${state.tab === id}">${label}${extra}</button>`;
    zone('onglets').innerHTML =
      onglet('amis', 'Amis', ` <span class="amis-compte">${enLigne}/${n}</span>${badge(nonLusAmis)}`) +
      onglet('groupes', 'Groupes', ` <span class="amis-compte">${groupes().length}</span>${
        nonLusGroupes ? badge(nonLusGroupes) : state.nouveaux.size ? pointNouveau('Nouveau groupe') : ''}`) +
      onglet('demandes', 'Demandes', badge(recues, 'demande')) +
      onglet('suggestions', 'Suggestions');
    const filtre = state.root.querySelector('[data-champ="filtre"]');
    filtre.hidden = state.tab === 'suggestions';
    const pied = zone('col-pied');
    pied.hidden = state.tab !== 'groupes';
    if (state.tab === 'groupes' && !pied.firstChild) {
      pied.innerHTML = '<button class="amis-btn amis-creer" data-act="nouveau-groupe">+ Créer un groupe</button>';
    }
  }

  const correspond = (u) => {
    const f = state.filter.trim().toLowerCase();
    if (!f) return true;
    return [u.name, u.username, u.minecraft].some((v) => String(v || '').toLowerCase().includes(f));
  };

  function ligneUtilisateur(u, { droite = '', sous = '', statut = null, act = '', id = '', actif = false, carte = false } = {}) {
    const dedans = `${avatar(u)}${statut ? `<i class="amis-pastille" data-statut="${esc(statut)}"></i>` : ''}`;
    // L'avatar d'un ami ouvre sa carte de profil ; le reste de la ligne, la conversation.
    const cadre = carte && u.id
      ? `<button type="button" class="amis-av-cadre amis-av-btn" data-act="carte" data-uid="${esc(u.id)}" aria-label="${esc(`Profil de ${u.name}`)}">${dedans}</button>`
      : `<span class="amis-av-cadre">${dedans}</span>`;
    return `<div class="amis-ligne${actif ? ' actif' : ''}"${act ? ` data-act="${act}" data-id="${esc(id)}"` : ''}>
      ${cadre}
      <span class="amis-ligne-txt"><b>${act ? `<button type="button" class="carte-lien" data-act="${act}" data-id="${esc(id)}"${actif ? ' aria-current="true"' : ''}>${esc(u.name)}</button>` : esc(u.name)}${insigne(u)}</b><small>${esc(sous)}</small></span>
      ${droite}
    </div>`;
  }

  const bouton = (act, id, label, cls = '') => {
    const occupe = state.busy.has(`${act}:${id}`);
    return `<button class="amis-btn amis-mini ${cls}" data-act="${act}" data-id="${esc(id)}"${occupe ? ' disabled' : ''}>${esc(label)}</button>`;
  };

  function vide(texte) {
    return `<div class="amis-vide">${esc(texte)}</div>`;
  }

  /** Grand panneau sans conversation : un titre, et le geste qui en ouvre une. */
  function accueilFiche() {
    if (!state.snap) return ['', ''];
    if (state.tab === 'groupes') return [groupes().length ? 'Choisis un groupe' : 'Aucun groupe', '<button class="amis-btn amis-plein" data-act="nouveau-groupe">Créer un groupe</button>'];
    const seul = !state.snap.friends.length;
    return [seul ? 'Ajoute ton premier ami' : 'Choisis une conversation', `<button class="amis-btn${seul ? ' amis-plein' : ''}" data-act="chercher-ami">Ajouter un ami</button>`];
  }

  const pastilleNonLus = (n) => (n > 0 ? `<span class="amis-badge amis-badge-ligne" data-genre="messages" title="${esc(`${n} non lu${n > 1 ? 's' : ''}`)}">${n > 99 ? '99+' : n}</span>` : '');

  /** Apercu du dernier message d'un groupe. */
  function apercu(c) {
    const l = c.last;
    if (!l) return `${(c.members || []).length} membres`;
    if (l.kind !== 'text') return evenement(l);
    const qui = l.authorId === moiId() ? 'Toi' : joueur(l.authorId).name;
    return `${qui} : ${resumeMessage(l)}`;
  }

  function rendreListe() {
    const el = zone('liste');
    const s = state.snap;
    if (!s) {
      el.innerHTML = vide(state.error ? 'Liste indisponible' : 'Chargement');
      return;
    }

    if (state.tab === 'amis') {
      const liste = s.friends.filter(correspond);
      el.innerHTML = liste.length
        ? liste.map((f) => ligneUtilisateur(f, {
          sous: resume(f),
          statut: statutDe(f),
          act: 'choisir',
          id: f.id,
          carte: true,
          actif: state.vue === 'ami' && state.selected === f.id,
          droite: pastilleNonLus(directDe(f.id)?.unread || 0),
        })).join('')
        : vide(s.friends.length ? 'Aucun ami ne correspond' : 'Aucun ami pour le moment');
      return;
    }

    if (state.tab === 'groupes') {
      if (state.convs === null) {
        el.innerHTML = vide('Chargement');
        return;
      }
      const f = state.filter.trim().toLowerCase();
      const liste = groupes().filter((c) => !f || String(c.name || '').toLowerCase().includes(f)
        || (c.members || []).some((m) => m && correspond(m)));
      el.innerHTML = liste.length
        ? liste.map((c) => ligneUtilisateur({ name: c.name || 'Groupe', logo: c.logo || null }, {
          sous: apercu(c),
          act: 'choisir-groupe',
          id: c.id,
          actif: state.vue === 'groupe' && state.groupe === c.id,
          droite: c.unread ? pastilleNonLus(c.unread) : state.nouveaux.has(c.id) ? pointNouveau('Nouveau groupe') : '',
        })).join('')
        : vide(groupes().length ? 'Aucun groupe ne correspond' : 'Aucun groupe');
      return;
    }

    if (state.tab === 'demandes') {
      const recues = s.incoming.filter((r) => correspond(r.user));
      const envoyees = s.outgoing.filter((r) => correspond(r.user));
      const f = state.filter.trim().toLowerCase();
      const invites = state.invites.filter((i) => !f || String(i.name || '').toLowerCase().includes(f) || (i.by && correspond(i.by)));
      el.innerHTML = `
        ${invites.length ? `<div class="amis-titre">Groupes <span class="amis-compte">${invites.length}</span></div>
        ${invites.map((i) => ligneUtilisateur({ name: i.name || 'Groupe', logo: i.logo || null }, {
    sous: [i.by?.name, `${i.members} membre${i.members > 1 ? 's' : ''}`].filter(Boolean).join(' · '),
    droite: `<span class="amis-actions">${bouton('groupe-accepter', i.id, 'Rejoindre', 'amis-plein')}${bouton('groupe-refuser', i.id, 'Refuser')}</span>`,
  })).join('')}` : ''}
        <div class="amis-titre">Reçues <span class="amis-compte">${recues.length}</span></div>
        ${recues.length ? recues.map((r) => ligneUtilisateur(r.user, {
          sous: r.user.minecraft ? `${r.user.username} · ${r.user.minecraft}` : r.user.username,
          droite: `<span class="amis-actions">${bouton('accepter', r.id, 'Accepter', 'amis-plein')}${bouton('refuser', r.id, 'Refuser')}</span>`,
        })).join('') : vide('Aucune demande reçue')}
        <div class="amis-titre">Envoyées <span class="amis-compte">${envoyees.length}</span></div>
        ${envoyees.length ? envoyees.map((r) => ligneUtilisateur(r.user, {
          sous: r.user.minecraft ? `${r.user.username} · ${r.user.minecraft}` : r.user.username,
          droite: `<span class="amis-actions">${bouton('annuler', r.id, 'Annuler')}</span>`,
        })).join('') : vide('Aucune demande envoyée')}`;
      return;
    }

    // Suggestions
    if (state.suggestions === null) {
      el.innerHTML = vide('Chargement');
      return;
    }
    el.innerHTML = state.suggestions.length
      ? state.suggestions.map((u) => ligneUtilisateur(u, {
        sous: (u.shared || []).length ? `${u.shared.length} serveur${u.shared.length > 1 ? 's' : ''} en commun : ${u.shared.slice(0, 3).join(', ')}` : 'Amis en commun',
        droite: `<span class="amis-actions">${bouton('demander', u.id, 'Ajouter', 'amis-plein')}</span>`,
      })).join('')
      : vide('Aucune suggestion');
  }

  /* -------------------------------------------------- panneau de droite */

  function cleFiche() {
    if (state.vue === 'ami' && trouverAmi(state.selected)) return `a:${state.selected}`;
    if (state.vue === 'groupe' && state.groupe) return `g:${state.groupe}`;
    if (state.vue === 'creer') return 'creer';
    return '';
  }

  function rendreFiche() {
    const el = zone('fiche');
    const cle = cleFiche();
    if (!cle) {
      el.dataset.cle = '';
      const [titre, geste] = accueilFiche();
      const html = titre ? `<div class="amis-accueil"><strong>${titre}</strong>${geste}</div>` : '';
      if (el.innerHTML !== html) el.innerHTML = html;
      return;
    }
    if (el.dataset.cle !== cle) {
      el.dataset.cle = cle;
      if (cle === 'creer') {
        construireCreation(el);
        return;
      }
      const nom = state.vue === 'ami' ? trouverAmi(state.selected)?.name : trouverConv(state.groupe)?.name;
      el.innerHTML = `
        <div class="amis-conv-tete" data-zone="conv-tete"></div>
        <div class="amis-logo-edit" data-zone="conv-logo" hidden></div>
        <div class="amis-membres" data-zone="conv-membres" hidden></div>
        <div class="amis-fil" data-zone="fil"></div>
        <div class="amis-ecrit" data-zone="ecrit"></div>
        <div class="amis-saisie-bloc">
          <div class="amis-contexte" data-zone="contexte" hidden></div>
          <div class="amis-pieces" data-zone="pieces" hidden></div>
          <div class="amis-captures" data-zone="captures" hidden></div>
          <div class="amis-saisie">
            <button class="amis-btn amis-icone" data-act="joindre" title="Joindre une image" aria-label="Joindre une image">+</button>
            <button class="amis-btn amis-mini amis-saisie-btn" data-act="captures" aria-expanded="false">Captures</button>
            <textarea class="amis-champ amis-message" data-champ="message" rows="1" maxlength="${MAX_TEXTE}" spellcheck="true" aria-label="Message"
                      placeholder="${esc(`Message ${state.vue === 'ami' ? 'à' : 'dans'} ${nom || ''}`.trim())}"></textarea>
            <span data-zone="saisie-outils"></span>
            <button class="amis-btn amis-plein" data-act="envoyer">Envoyer</button>
          </div>
          <input type="file" data-champ="fichiers" accept="${TYPES_IMAGE.join(',')}" multiple hidden />
        </div>`;
      const champ = el.querySelector('[data-champ="message"]');
      champ.value = state.brouillons.get(cle) || '';
      ajusterChamp(champ);
      state.chat.sig = '';
      rendreSaisieOutils();
    }
    if (cle === 'creer') {
      rendreCreationListe();
      return;
    }
    rendreTete();
    rendreMembres();
    rendreFil();
    rendreContexte();
    rendrePieces();
  }

  function rendreSaisieOutils() {
    const el = zone('saisie-outils');
    if (!el) return;
    el.innerHTML = state.maPartie
      ? `<button class="amis-btn amis-mini amis-saisie-btn" data-act="partie" title="${esc(`Inviter à rejoindre ${state.maPartie.name}`)}">Inviter en partie</button>`
      : '';
  }

  function rendreTete() {
    const el = zone('conv-tete');
    if (!el) return;
    const champ = el.querySelector('[data-champ="nom-groupe"]');
    if (champ && document.activeElement === champ) {
      // Saisie du nom en cours : le champ reste, seul le logo se met a jour.
      const c = trouverConv(state.groupe);
      const logo = el.querySelector('.amis-logo');
      if (c && logo) logo.outerHTML = logoGroupe({ name: c.name, logo: c.logo });
      rendreLogoEdition();
      return;
    }

    if (state.vue === 'ami') {
      const f = trouverAmi(state.selected);
      if (!f) return;
      const st = statutDe(f);
      let ligne;
      if (f.playing) {
        ligne = `Joue à ${f.playing.name || 'un serveur privé'} depuis ${duree(f.playing.since)}`;
      } else if (st === 'offline') {
        ligne = f.lastSeenAt ? `Vu il y a ${duree(f.lastSeenAt)}` : 'Hors ligne';
      } else {
        ligne = f.customStatus || STATUTS[st];
      }
      const confirmer = state.confirmRemove === f.id;
      el.classList.toggle('amis-conv-tete-profil', state.profil);
      if (state.profil) {
        const grand = { ...f, avatar: https(f.avatarUrl) || f.avatar };
        el.innerHTML = `
        <div class="amis-pf-banniere${https(f.bannerUrl) ? '' : ' vide'}"></div>
        <div class="amis-pf-corps">
          <button type="button" class="amis-av-cadre amis-av-btn amis-pf-av" data-act="carte" data-uid="${esc(f.id)}" aria-label="${esc(`Profil de ${f.name}`)}">${avatar(grand, 'amis-av-grand')}<i class="amis-pastille" data-statut="${esc(st)}"></i></button>
          <span class="amis-actions amis-pf-actions">
            ${f.playing?.joinable ? `<button class="amis-btn amis-mini amis-plein" data-act="rejoindre" data-instance="${esc(f.playing.instance)}">Rejoindre</button>` : ''}
            <button class="amis-btn amis-mini actif" data-act="profil" aria-expanded="true">Profil</button>
            <button class="amis-btn amis-mini${confirmer ? ' amis-danger' : ''}" data-act="retirer" data-id="${esc(f.id)}"
              ${state.busy.has(`retirer:${f.id}`) ? 'disabled' : ''}>${confirmer ? 'Confirmer le retrait' : 'Retirer'}</button>
          </span>
          <div class="amis-pf-txt">
            <div class="amis-pf-nom"><b title="${esc(`Amis depuis le ${date(f.friendsSince)}`)}">${esc(f.name)}</b>${insigne(f)}</div>
            <small>${esc(f.username)}${f.minecraft ? ` · ${esc(f.minecraft)}` : ''}</small>
            <span class="amis-pf-statut"><i class="amis-pastille amis-pastille-ligne" data-statut="${esc(st)}"></i>${esc(ligne)}</span>
            ${f.bio ? `<p class="amis-bio">${esc(f.bio)}</p>` : ''}
          </div>
        </div>`;
        poserBanniere(el.querySelector('.amis-pf-banniere'), f.bannerUrl);
        return;
      }
      el.innerHTML = `
        <button type="button" class="amis-av-cadre amis-av-btn" data-act="carte" data-uid="${esc(f.id)}" aria-label="${esc(`Profil de ${f.name}`)}">${avatar(f)}<i class="amis-pastille" data-statut="${esc(st)}"></i></button>
        <span class="amis-ligne-txt">
          <b title="${esc(`Amis depuis le ${date(f.friendsSince)}`)}">${esc(f.name)}${insigne(f)}</b>
          <small>${esc(f.username)}${f.minecraft ? ` · ${esc(f.minecraft)}` : ''} · ${esc(ligne)}</small>
        </span>
        <span class="amis-actions">
          ${f.playing?.joinable ? `<button class="amis-btn amis-mini amis-plein" data-act="rejoindre" data-instance="${esc(f.playing.instance)}">Rejoindre</button>` : ''}
          <button class="amis-btn amis-mini" data-act="profil" aria-expanded="false">Profil</button>
          <button class="amis-btn amis-mini${confirmer ? ' amis-danger' : ''}" data-act="retirer" data-id="${esc(f.id)}"
            ${state.busy.has(`retirer:${f.id}`) ? 'disabled' : ''}>${confirmer ? 'Confirmer le retrait' : 'Retirer'}</button>
        </span>`;
      return;
    }
    el.classList.remove('amis-conv-tete-profil');

    const c = trouverConv(state.groupe);
    const nom = c?.name || 'Groupe';
    const n = (c?.members || []).length;
    if (state.renommer) {
      // Un changement de logo redessine l'en-tete : le nom en cours de saisie reste.
      const saisi = el.querySelector('[data-champ="nom-groupe"]')?.value;
      el.innerHTML = `
        ${logoGroupe({ name: nom, logo: state.logoBrouillon || c?.logo })}
        <input class="amis-champ amis-nom-groupe" data-champ="nom-groupe" maxlength="40" autocomplete="off" value="${esc(saisi ?? nom)}" />
        <span class="amis-actions">
          <button class="amis-btn amis-mini amis-plein" data-act="renommer-ok">Enregistrer</button>
          <button class="amis-btn amis-mini" data-act="renommer-annuler">Fermer</button>
        </span>`;
      if (saisi === undefined) {
        const champ = el.querySelector('[data-champ="nom-groupe"]');
        champ.focus();
        champ.select();
      }
      rendreLogoEdition();
      return;
    }
    rendreLogoEdition();
    const confirmer = state.confirmLeave === state.groupe;
    const dedans = [...(c?.members || []), ...(c?.pending || [])];
    const invitables = (state.snap?.friends || []).filter((f) => !dedans.some((m) => m && m.id === f.id));
    el.innerHTML = `
      ${logoGroupe({ name: nom, logo: c?.logo })}
      <span class="amis-ligne-txt">
        <b>${esc(nom)}</b>
        <small>${n} membre${n > 1 ? 's' : ''}</small>
      </span>
      <span class="amis-actions">
        <button class="amis-btn amis-mini${state.membres ? ' actif' : ''}" data-act="membres" aria-expanded="${state.membres}">Membres</button>
        <span class="amis-statut-choix">
          <button class="amis-btn amis-mini" data-act="inviter-menu" aria-haspopup="true" aria-expanded="${state.inviter}"
            ${n >= MAX_MEMBRES ? 'disabled' : ''}>Inviter &#x25BE;</button>
          <div class="amis-menu amis-menu-droite" ${state.inviter ? '' : 'hidden'}>
            ${invitables.length
    ? invitables.map((f) => `<button class="amis-menu-item" data-act="inviter" data-id="${esc(f.id)}"
                ${state.busy.has(`inviter:${f.id}`) ? 'disabled' : ''}>${avatar(f, 'amis-av-mini')}${esc(f.name)}</button>`).join('')
    : vide('Tous tes amis sont déjà là')}
          </div>
        </span>
        <button class="amis-btn amis-mini" data-act="renommer">Modifier le groupe</button>
        <button class="amis-btn amis-mini${confirmer ? ' amis-danger' : ''}" data-act="quitter"
          ${state.busy.has(`quitter:${state.groupe}`) ? 'disabled' : ''}>${confirmer ? 'Confirmer' : 'Quitter'}</button>
      </span>`;
  }

  /** Reglages du groupe : couleur et icone du logo, appliquees seulement a l'enregistrement. */
  function rendreLogoEdition() {
    const el = zone('conv-logo');
    if (!el) return;
    const c = state.vue === 'groupe' ? trouverConv(state.groupe) : null;
    el.hidden = !(c && state.renommer);
    if (el.hidden) {
      el.innerHTML = '';
      return;
    }
    const l = state.logoBrouillon || c.logo || {};
    const cur = /^#[0-9a-f]{6}$/i.test(l.color || '') ? l.color.toLowerCase() : null;
    const fond = cur ? ` data-st="--logo:${cur}"` : '';
    const teinte = cur ? ` amis-logo-${encre(cur)}` : '';
    const occupe = state.busy.has(`logo:${c.id}`) ? ' disabled' : '';
    el.innerHTML = `
      <div class="amis-titre">Couleur</div>
      <div class="amis-logo-couleurs">
        ${PALETTE.map((col) => `<button class="amis-couleur${col === cur ? ' actif' : ''}" data-act="logo-couleur" data-val="${col}" data-st="--logo:${col}"
          title="${col}" aria-label="${col}"${occupe}></button>`).join('')}
        <label class="amis-couleur amis-couleur-libre${cur && !PALETTE.includes(cur) ? ' actif' : ''}" title="Autre couleur">
          <input type="color" data-champ="logo-couleur" value="${cur || '#6b7280'}"${occupe} /></label>
      </div>
      <div class="amis-titre">Icône</div>
      <div class="amis-logo-icones">
        <button class="amis-av amis-logo amis-logo-choix${teinte}${!l.icon && !l.image ? ' actif' : ''}"${fond} data-act="logo-icone" data-val="" title="Initiale"${occupe}>${esc(String(c.name || '?').charAt(0).toUpperCase())}</button>
        ${Object.keys(ICONES).map((k) => `<button class="amis-av amis-logo amis-logo-choix${teinte}${l.icon === k ? ' actif' : ''}"${fond} data-act="logo-icone" data-val="${k}"${occupe}>${svgIcone(k)}</button>`).join('')}
        <button class="amis-btn amis-mini amis-logo-image${l.image ? ' actif' : ''}" data-act="logo-image"${occupe}>Image</button>
      </div>
      <input type="file" data-champ="logo-fichier" accept="${TYPES_IMAGE.join(',')}" hidden />`;
  }

  /** Changement de logo : affiche aussitot, le HUB valide et renvoie le logo retenu. */
  async function changerLogo(look, fichier = null) {
    const id = state.groupe;
    const c = trouverConv(id);
    if (!c || state.busy.has(`logo:${id}`)) return;
    // Essais dans les reglages : rien ne part au HUB avant « Enregistrer »,
    // sinon chaque clic laissait « X a change le logo du groupe » dans le fil.
    if (state.renommer) {
      const b = { ...(state.logoBrouillon || c.logo || {}) };
      if (fichier) { b.fichier = fichier; b.image = 'brouillon'; b.icon = null; }
      else {
        Object.assign(b, look);
        if (look.icon !== undefined) { b.image = null; b.fichier = null; }
      }
      state.logoBrouillon = b;
      rendreTete();
      rendreLogoEdition();
      return;
    }
    const avant = c.logo || null;
    if (!fichier) {
      c.logo = { ...(avant || {}), ...look };
      if (look.icon !== undefined) c.logo.image = null;
    }
    state.busy.add(`logo:${id}`);
    rendreListe();
    rendreTete();
    try {
      const logo = fichier ? await api.groupLogo(id, fichier) : await api.groupLook(id, look);
      const conv = trouverConv(id);
      if (conv && logo) conv.logo = logo;
      state.error = null;
    } catch (err) {
      const conv = trouverConv(id);
      if (conv) conv.logo = avant;
      state.error = message(err);
    }
    state.busy.delete(`logo:${id}`);
    rendreErreur();
    rendreListe();
    rendreTete();
    sonderChat();
  }

  function rendreMembres() {
    const el = zone('conv-membres');
    if (!el) return;
    const c = state.vue === 'groupe' ? trouverConv(state.groupe) : null;
    el.hidden = !(c && state.membres);
    if (el.hidden) return;
    // Membres et invites : un clic ouvre leur carte de profil.
    const membre = (m, cls, etiquette) => `<button type="button" class="amis-membre ${cls}" data-act="carte" data-uid="${esc(m.id)}"
      aria-label="${esc(`Profil de ${m.name}`)}">${avatar(m, 'amis-av-mini')}${esc(m.name)}${etiquette ? ` <span class="amis-etiquette">${etiquette}</span>` : ''}</button>`;
    el.innerHTML = (c.members || []).filter(Boolean).map((m) => membre(m, '', m.id === c.ownerId ? 'Créateur' : '')).join('')
      + (c.pending || []).filter(Boolean).map((m) => membre(m, 'amis-membre-attente', 'Invité')).join('');
  }

  /**
   * Evenement de groupe en morceaux : texte simple, ou nom a mettre en gras.
   * « join » part du HUB a l'arrivee effective : ajout direct ou invitation
   * acceptee, signe par l'inviteur, ou par l'arrivant si l'inviteur est parti.
   */
  function morceauxEvenement(m) {
    const moi = moiId();
    const auteurMoi = m.authorId === moi;
    const nom = (id) => ({ b: joueur(id).name });
    const sujet = auteurMoi ? ['Tu as'] : [nom(m.authorId), ' a'];
    switch (m.kind) {
      case 'create': return [...sujet, ' créé le groupe', ...(m.text ? [' ', { b: m.text }] : [])];
      case 'join':
        if (!m.targetId || m.targetId === m.authorId) return [...sujet, ' rejoint le groupe'];
        if (m.targetId === moi) return [nom(m.authorId), ' t’a ajouté au groupe'];
        return [...sujet, ' ajouté ', nom(m.targetId), ' au groupe'];
      case 'leave': return [...sujet, ' quitté le groupe'];
      case 'rename': return [...sujet, ' renommé le groupe', ...(m.text ? [' en ', { b: m.text }] : [])];
      case 'logo': return [...sujet, ' changé le logo du groupe'];
      default: return [];
    }
  }

  /** Texte d'un evenement de groupe (apercu de la liste). */
  const evenement = (m) => morceauxEvenement(m).map((x) => (typeof x === 'string' ? x : x.b)).join('');

  /** Meme texte pour le fil, noms en gras, tout echappe. */
  const evenementHtml = (m) => morceauxEvenement(m).map((x) => (typeof x === 'string' ? esc(x) : `<b>${esc(x.b)}</b>`)).join('');

  /** « Est en train d'ecrire », sous le fil. */
  function rendreEcrit() {
    const el = zone('ecrit');
    if (!el) return;
    const noms = state.chat.typing.filter((id) => id !== moiId()).map((id) => joueur(id).name);
    if (!noms.length) {
      el.textContent = '';
      el.classList.remove('actif');
      return;
    }
    el.classList.add('actif');
    el.textContent = noms.length === 1
      ? `${noms[0]} est en train d’écrire…`
      : noms.length <= 3 ? `${noms.slice(0, -1).join(', ')} et ${noms[noms.length - 1]} écrivent…` : 'Plusieurs personnes écrivent…';
  }

  /** Citation au-dessus d'un message. */
  function citation(r) {
    if (!r) return '';
    if (r.missing) return '<div class="amis-citation"><span class="amis-dim">Message indisponible</span></div>';
    const u = joueur(r.authorId);
    let extrait;
    if (r.deleted) extrait = '<i class="amis-dim">Message supprimé</i>';
    else if (r.text) extrait = esc(r.text);
    else if (r.images) extrait = `<i class="amis-dim">${r.images > 1 ? `${r.images} images` : 'Image'}</i>`;
    else if (r.card) extrait = '<i class="amis-dim">Invitation en partie</i>';
    else extrait = '';
    return `<div class="amis-citation" data-act="aller" data-mid="${r.id}">${avatar(u, 'amis-av-mini')}<b>${esc(u.name)}</b><span>${extrait}</span></div>`;
  }

  function images(m) {
    if (!m.images?.length) return '';
    return `<div class="amis-imgs${m.images.length > 1 ? ' plusieurs' : ''}">${m.images.map((im, i) => {
      const src = https(im.thumb) || https(im.url);
      if (!src) return '';
      const dim = im.w > 0 && im.h > 0 ? ` width="${Math.round(im.w)}" height="${Math.round(im.h)}"` : '';
      return `<button class="amis-img" data-act="voir" data-mid="${m.id}" data-i="${i}"><img src="${esc(src)}" alt=""${dim} loading="lazy" referrerpolicy="no-referrer" /></button>`;
    }).join('')}</div>`;
  }

  function carteJeu(m, mien) {
    const c = m.card;
    if (!c || c.type !== 'game') return '';
    let action = '';
    if (!mien) {
      action = c.joinable
        ? `<button class="amis-btn amis-mini amis-plein" data-act="rejoindre" data-instance="${esc(c.instance)}">Rejoindre</button>`
        : '<span class="amis-etiquette">Pas dans ta bibliothèque</span>';
    }
    return `<div class="amis-carte amis-carte-jeu">
      <span class="amis-carte-ic amis-av-vide">&#x25B6;</span>
      <div class="amis-carte-txt"><small>Invitation en partie</small><b>${esc(c.name)}</b></div>
      ${action}
    </div>`;
  }

  function reactions(m) {
    const reacs = (m.reactions || []).filter((r) => r.n > 0);
    if (!reacs.length) return '';
    return `<div class="amis-reacs">${reacs.map((r) => {
      const noms = (r.users || []).map((u) => joueur(u).name).join(', ');
      return `<button class="amis-reac${r.me ? ' moi' : ''}" data-act="reac" data-mid="${m.id}" data-e="${esc(r.e)}" title="${esc(noms)}">${esc(r.e)}<span>${r.n}</span></button>`;
    }).join('')}</div>`;
  }

  const transferable = (m) => Boolean(m && !m.deleted && (m.text || m.images?.length));
  const estTransfere = (m) => m?.card?.type === 'forward';

  /**
   * Barre d'outils au survol (ou au focus) d'un message, comme sur Discord :
   * trois reactions rapides, puis emoji, Repondre, Transferer et « … ». Elle
   * reste affichee tant que son menu ou le selecteur d'emoji est ouvert.
   */
  function outils(m, mien, favoris) {
    const chat = state.chat;
    const ouvert = chat.reagir === m.id || chat.menu === m.id;
    const transf = transferable(m);
    const bouton = (act, pic, label, extra = '') =>
      `<button type="button" data-act="${act}" data-mid="${m.id}" title="${esc(label)}" aria-label="${esc(label)}"${extra}>${picto(pic)}</button>`;
    const picker = chat.reagir === m.id
      ? `<div class="amis-emojis amis-flot-msg" role="menu">${EMOJIS.map((e) => `<button type="button" role="menuitem" data-act="reac" data-mid="${m.id}" data-e="${esc(e)}" aria-label="${esc(e)}">${e}</button>`).join('')}</div>`
      : '';
    let menu = '';
    if (chat.menu === m.id) {
      const confirmer = chat.supprimer === m.id;
      const item = (act, pic, label, cls = '', off = false) =>
        `<button type="button" class="amis-menu-item ${cls}" role="menuitem" data-act="${act}" data-mid="${m.id}"${off ? ' disabled' : ''}>${picto(pic)}<span>${esc(label)}</span></button>`;
      menu = `<div class="amis-menu amis-menu-msg amis-flot-msg" role="menu">
        ${m.text ? item('copier', 'copier', 'Copier le texte') : ''}
        ${mien && !estTransfere(m) ? item('modifier', 'modifier', 'Modifier') : ''}
        ${item('repondre', 'repondre', 'Répondre')}
        ${item('transferer', 'transferer', 'Transférer', '', !transf)}
        ${mien ? `<span class="amis-menu-sep"></span>${item('supprimer', 'supprimer', confirmer ? 'Confirmer la suppression' : 'Supprimer', 'amis-danger-txt')}` : ''}
      </div>`;
    }
    return `<div class="amis-outils${ouvert ? ' ouvert' : ''}" role="toolbar" aria-label="Actions du message">
      ${favoris.map((e) => `<button type="button" class="amis-outils-reac" data-act="reac" data-mid="${m.id}" data-e="${esc(e)}" title="${esc(`Réagir avec ${e}`)}" aria-label="${esc(`Réagir avec ${e}`)}">${esc(e)}</button>`).join('')}
      <span class="amis-outils-sep" aria-hidden="true"></span>
      ${bouton('reagir', 'emoji', 'Ajouter une réaction', ` aria-haspopup="menu" aria-expanded="${chat.reagir === m.id}"`)}
      ${bouton('repondre', 'repondre', 'Répondre')}
      ${bouton('transferer', 'transferer', 'Transférer', transf ? '' : ' disabled')}
      ${bouton('menu-msg', 'plus', 'Plus', ` aria-haspopup="menu" aria-expanded="${chat.menu === m.id}"`)}
      ${picker}${menu}
    </div>`;
  }

  /** Accuse de lecture sous le dernier message du joueur : « Lu », ou « Lu par N » en groupe. */
  function accuse(chat, dernierMien) {
    if (!dernierMien) return '';
    const lecteurs = Object.entries(chat.reads || {}).filter(([, id]) => Number(id) >= dernierMien.id).map(([u]) => u);
    if (!lecteurs.length) return '';
    if (state.vue === 'ami') return '<div class="amis-lu">Lu</div>';
    const total = Object.keys(chat.reads || {}).length;
    const noms = lecteurs.map((u) => joueur(u).name).join(', ');
    return `<div class="amis-lu" title="${esc(noms)}">${lecteurs.length >= total ? 'Lu par tous' : `Lu par ${lecteurs.length}`}</div>`;
  }

  /**
   * Fil de la conversation. Reconstruit seulement s'il a change ; colle au bas
   * si le joueur y etait deja (ou s'il vient d'ecrire), garde sa place s'il lit
   * plus haut, et ne bouge pas quand l'historique s'ajoute au-dessus.
   */
  function rendreFil(forcerBas = false, garderPlace = false) {
    const el = zone('fil');
    if (!el) return;
    const chat = state.chat;
    const dernier = chat.messages[chat.messages.length - 1];
    const sig = [chat.messages.length, dernier?.id, chat.v, chat.charge, chat.more, chat.pending.map((p) => p.etat).join(','),
      moiId(), state.liensV, chat.reagir, chat.menu, chat.supprimer, chat.reponse, chat.edition].join(':');
    if (sig === chat.sig && !forcerBas) return;
    const etaitEnBas = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    const hauteur = el.scrollHeight;
    const haut = el.scrollTop;
    chat.sig = sig;

    if (!chat.charge && chat.convId) {
      el.innerHTML = vide('Chargement');
      return;
    }
    // Le fil se reconstruit a chaque nouveaute : on note le focus clavier pour le rendre ensuite.
    const actif = document.activeElement;
    const focusMid = actif && el.contains(actif) ? actif.closest('.amis-msg')?.dataset.mid : null;
    const focusAct = focusMid && actif.dataset?.act ? `${actif.dataset.act}|${actif.dataset.e || ''}` : null;

    const groupe = state.vue === 'groupe';
    const moi = moiId();
    const favoris = reacsFavorites();
    const liste = chat.messages;
    const dernierMien = [...liste].reverse().find((m) => m.kind === 'text' && m.authorId === moi && !m.deleted) || null;
    let html = chat.more ? '<div class="amis-vide amis-plus">…</div>' : '';
    let jourPrec = '';
    let prec = null;
    for (let i = 0; i < liste.length; i++) {
      const m = liste[i];
      const j = jour(m.createdAt);
      // Separateur ou evenement : le bloc en cours se ferme d'abord.
      if (prec && (j !== jourPrec || m.kind !== 'text')) {
        html += '</div>';
        prec = null;
      }
      if (j !== jourPrec) {
        html += `<div class="amis-jour"><span>${esc(j)}</span></div>`;
        jourPrec = j;
        prec = null;
      }
      if (m.kind !== 'text') {
        // Evenements identiques a la suite (meme auteur, meme type, meme cible, meme jour) :
        // une seule ligne avec leur nombre, a l'heure du dernier.
        let n = 1;
        while (i + n < liste.length) {
          const x = liste[i + n];
          if (x.kind !== m.kind || (x.authorId || null) !== (m.authorId || null) || (x.targetId || null) !== (m.targetId || null) || jour(x.createdAt) !== j) break;
          n++;
        }
        const dernier = liste[i + n - 1];
        if (!morceauxEvenement(dernier).length) {
          i += n - 1;
          continue;
        }
        html += `<div class="amis-evt" data-genre="${esc(dernier.kind)}" role="note" title="${esc(complet(dernier.createdAt))}"><span class="amis-evt-txt">${evenementHtml(dernier)}${
          n > 1 ? ` <span class="amis-evt-n">×${n}</span>` : ''}</span><time>${esc(heure(dernier.createdAt))}</time></div>`;
        i += n - 1;
        prec = null;
        continue;
      }
      const mien = m.authorId === moi;
      // Messages rapproches d'un meme auteur : une seule tete de bloc. Une reponse en ouvre une nouvelle.
      const suite = prec && prec.authorId === m.authorId && !m.replyTo && new Date(m.createdAt) - new Date(prec.createdAt) < 5 * 60 * 1000;
      if (!suite) {
        if (prec) html += '</div>';
        html += `<div class="amis-bloc${mien ? ' moi' : ''}">`;
      }
      const u = joueur(m.authorId);
      const autre = groupe && !mien;
      const profil = autre && m.authorId
        ? (inner, cls) => `<button type="button" class="${cls}" data-act="carte" data-uid="${esc(m.authorId)}" title="${esc(u.name)}" aria-label="${esc(`Profil de ${u.name}`)}">${inner}</button>`
        : (inner) => inner;
      const classes = ['amis-msg'];
      if (!suite) classes.push('tete');
      if (chat.reponse === m.id || chat.edition === m.id) classes.push('cible');
      if (chat.reagir === m.id || chat.menu === m.id) classes.push('ouvert');
      html += `<div class="${classes.join(' ')}" data-mid="${m.id}" tabindex="0">`;
      if (autre) html += `<div class="amis-msg-gout">${suite ? '' : profil(avatar(u, 'amis-av-mini'), 'amis-av-btn')}</div>`;
      html += '<div class="amis-msg-corps">';
      if (!suite) {
        html += `<div class="amis-bloc-tete">${autre ? `${profil(`<b>${esc(u.name)}</b>`, 'amis-nom-btn')}${insigne(u)}` : ''}<time>${esc(heure(m.createdAt))}</time></div>`;
      }
      html += citation(m.replyTo);
      if (m.deleted) {
        html += '<div class="amis-bulle amis-supprime">Message supprimé</div>';
      } else {
        if (estTransfere(m)) html += `<div class="amis-transfere">${picto('transferer')}<i>Transféré</i></div>`;
        if (m.text) {
          html += `<div class="amis-bulle${estTransfere(m) ? ' amis-bulle-transfere' : ''}" title="${esc(complet(m.createdAt))}">${enForme(m.text)}${
            m.editedAt ? `<span class="amis-modifie" title="${esc(complet(m.editedAt))}"> (modifié)</span>` : ''}</div>`;
        }
        html += images(m);
        html += carteJeu(m, mien);
        html += liensDe(m.text).slice(0, 3).map(carteLien).join('');
      }
      html += reactions(m);
      html += '</div>';
      if (!m.deleted) html += outils(m, mien, favoris);
      html += '</div>';
      if (dernierMien && m.id === dernierMien.id) html += accuse(chat, dernierMien);
      prec = m;
    }
    if (prec) html += '</div>';
    if (chat.pending.length) {
      html += '<div class="amis-bloc moi"><div class="amis-bloc-corps">';
      for (const p of chat.pending) {
        const quoi = [p.text, p.images ? `${p.images} image${p.images > 1 ? 's' : ''}` : '', p.partie ? 'Invitation en partie' : ''].filter(Boolean).join(' · ');
        html += `<div class="amis-bulle amis-bulle-${p.etat}">${esc(quoi)}</div>`;
        html += p.etat === 'echec'
          ? `<div class="amis-bulle-etat amis-danger-txt">${esc(p.erreur || 'Échec')} · <button class="amis-lien" data-act="reessayer" data-id="${esc(p.tmp)}">Réessayer</button> · <button class="amis-lien" data-act="abandonner" data-id="${esc(p.tmp)}">Annuler</button></div>`
          : '<div class="amis-bulle-etat">Envoi</div>';
      }
      html += '</div></div>';
    }
    if (!chat.messages.length && !chat.pending.length) html += vide('Aucun message');
    el.innerHTML = html;

    if (garderPlace) el.scrollTop = el.scrollHeight - hauteur + haut;
    else if (forcerBas || etaitEnBas || hauteur === 0) el.scrollTop = el.scrollHeight;
    filEnBas = el.scrollHeight - el.scrollTop - el.clientHeight < 40;

    if (focusMid) {
      const ligne = el.querySelector(`.amis-msg[data-mid="${Number(focusMid)}"]`);
      const btn = ligne && focusAct ? [...ligne.querySelectorAll('[data-act]')].find((b) => `${b.dataset.act}|${b.dataset.e || ''}` === focusAct) : null;
      (btn || ligne)?.focus({ preventScroll: true });
    }
    orienterFlottants(el);
  }

  /** Menu ou selecteur qui deborderait sous le fil : il s'ouvre vers le haut. */
  function orienterFlottants(fil) {
    const bas = fil.getBoundingClientRect().bottom;
    for (const f of fil.querySelectorAll('.amis-flot-msg')) {
      if (f.getBoundingClientRect().bottom > bas - 4) f.classList.add('haut');
    }
  }

  /** Bandeau au-dessus du champ : reponse ou modification en cours. */
  function rendreContexte() {
    const el = zone('contexte');
    if (!el) return;
    const chat = state.chat;
    if (chat.edition) {
      el.hidden = false;
      el.innerHTML = '<span><b>Modification</b> <span class="amis-dim">Échap pour annuler</span></span><button class="amis-lien" data-act="contexte-fermer">Annuler</button>';
      return;
    }
    const r = chat.reponse ? trouverMessage(chat.reponse) : null;
    if (r) {
      const u = joueur(r.authorId);
      el.hidden = false;
      el.innerHTML = `<span class="amis-contexte-txt">Réponse à <b>${esc(u.name)}</b> <span class="amis-dim">${esc(resumeMessage({ ...r, images: r.images?.length || 0 }).slice(0, 80))}</span></span>
        <button class="amis-lien" data-act="contexte-fermer">Annuler</button>`;
      return;
    }
    el.hidden = true;
    el.innerHTML = '';
  }

  /** Images en attente d'envoi, avec leur apercu local. */
  function rendrePieces() {
    const el = zone('pieces');
    if (!el) return;
    const pieces = state.chat.pieces;
    el.hidden = !pieces.length;
    el.innerHTML = pieces.map((p) => `<span class="amis-piece">
      ${p.apercu ? `<img src="${esc(p.apercu)}" alt="" />` : '<span class="amis-piece-vide"></span>'}
      <button class="amis-piece-x" data-act="piece-retirer" data-id="${esc(p.cle)}" title="Retirer" aria-label="Retirer">&#x2715;</button>
    </span>`).join('');
  }

  /** Titre d'une session de captures : « Hier, 21 h 40 ». */
  function titreSession(at) {
    const t = new Date(at);
    if (Number.isNaN(t.getTime())) return '';
    return `${jour(t)}, ${t.getHours()} h ${String(t.getMinutes()).padStart(2, '0')}`;
  }

  /** Captures (les plus recentes d'abord) groupees en sessions de jeu. */
  function sessions(items) {
    const out = [];
    for (const it of items) {
      const cur = out[out.length - 1];
      if (cur && cur.debut - it.at < SESSION_MS) {
        cur.items.push(it);
        cur.debut = it.at;
      } else out.push({ debut: it.at, items: [it] });
    }
    return out;
  }

  /** Galerie des captures du jeu : choix du serveur, sessions, selection de 4 au plus. */
  function rendreCaptures() {
    const el = zone('captures');
    if (!el) return;
    const c = state.chat.captures;
    const btn = state.root.querySelector('[data-act="captures"]');
    if (btn) btn.setAttribute('aria-expanded', String(Boolean(c)));
    el.hidden = !c;
    if (!c) {
      el.innerHTML = '';
      return;
    }
    const choix = (c.instances || []).map((i) => `<option value="${esc(i.id)}"${i.id === c.instance ? ' selected' : ''}>${esc(i.name)}</option>`).join('');
    const n = c.sel.size;
    const tete = `
      <div class="amis-captures-tete">
        <b>Captures</b>
        ${c.instances?.length ? `<select class="amis-champ amis-captures-choix" data-champ="captures-serveur">${choix}</select>` : ''}
        <span class="amis-captures-esp"></span>
        ${c.instance ? '<button class="amis-btn amis-mini" data-act="captures-dossier">Ouvrir le dossier</button>' : ''}
        <button class="amis-btn amis-mini amis-plein" data-act="captures-envoyer"${n ? '' : ' disabled'}>Envoyer${n ? ` (${n})` : ''}</button>
        <button class="amis-btn amis-mini amis-icone" data-act="captures" title="Fermer" aria-label="Fermer">&#x2715;</button>
      </div>`;
    let corps;
    if (c.charge) corps = vide('Chargement');
    else if (c.erreur) corps = vide(c.erreur);
    else if (!c.items?.length) corps = vide('Aucune capture');
    else {
      const plein = n >= MAX_PAR_MESSAGE;
      corps = sessions(c.items).map((sess) => `
        <div class="amis-titre amis-session">${esc(titreSession(sess.debut))}<span class="amis-compte"> · ${sess.items.length}</span></div>
        <div class="amis-captures-grille">${sess.items.map((it) => {
    const pris = c.sel.has(it.name);
    return `<button class="amis-capture${pris ? ' pris' : ''}" data-act="capture" data-id="${esc(it.name)}"
            title="${esc(complet(it.at))}" aria-pressed="${pris}"${!pris && plein ? ' disabled' : ''}>
            ${it.thumb ? `<img src="${esc(it.thumb)}" alt="" />` : '<span class="amis-piece-vide"></span>'}
            <small>${esc(heure(it.at))}</small>${pris ? `<i class="amis-capture-n">${[...c.sel].indexOf(it.name) + 1}</i>` : ''}</button>`;
  }).join('')}</div>`).join('')
        + (c.more ? '<button class="amis-btn amis-mini amis-captures-plus" data-act="captures-plus">Afficher plus</button>' : '');
    }
    const defilement = el.querySelector('.amis-captures-corps')?.scrollTop || 0;
    el.innerHTML = `${tete}<div class="amis-captures-corps">${corps}</div>`;
    el.querySelector('.amis-captures-corps').scrollTop = defilement;
  }

  async function ouvrirCaptures(instance = null, limite = 48) {
    const chat = state.chat;
    const avant = chat.captures;
    chat.captures = {
      ...(avant && avant.instance === instance ? avant : { items: [] }),
      charge: !(avant && avant.instance === instance && avant.items?.length),
      instance,
      sel: avant && avant.instance === instance ? avant.sel : new Set(),
      limite,
    };
    rendreCaptures();
    try {
      const r = await api.chatScreenshots(instance, limite);
      if (chat === state.chat && chat.captures) {
        const sel = chat.captures.instance === r?.instance ? chat.captures.sel : new Set();
        chat.captures = { ...(r || { items: [] }), sel, limite };
      }
    } catch (err) {
      if (chat === state.chat && chat.captures) chat.captures = { ...chat.captures, charge: false, erreur: message(err) };
    }
    if (chat === state.chat) rendreCaptures();
  }

  /** Envoi des captures choisies, avec le texte en cours et la citation. */
  function envoyerCaptures() {
    const chat = state.chat;
    const c = chat.captures;
    if (!c || !c.instance || !c.sel.size) return;
    const pieces = [...c.sel].slice(0, MAX_PAR_MESSAGE).map((name) => ({ cle: name, screenshot: { instance: c.instance, name } }));
    chat.captures = null;
    rendreCaptures();
    const champ = state.root.querySelector('[data-champ="message"]');
    const texte = champ ? champ.value.trim() : '';
    if (champ) viderChamp(champ);
    const reponse = chat.reponse;
    chat.reponse = null;
    rendreContexte();
    envoyer({ texte, pieces, reponse });
  }

  /** Champ de message : grandit jusqu'a 5 lignes. */
  function ajusterChamp(champ) {
    const lignes = Math.min(5, Math.max(1, champ.value.split('\n').length));
    if (champ.rows !== lignes) champ.rows = lignes;
  }

  /* ---------------------------------------------------- creation de groupe */

  function construireCreation(el) {
    const cr = state.creation;
    el.innerHTML = `
      <div class="amis-conv-tete">
        <span class="amis-ligne-txt"><b>Nouveau groupe</b></span>
        <span class="amis-actions"><button class="amis-btn amis-mini" data-act="creer-annuler">Annuler</button></span>
      </div>
      <input class="amis-champ" data-champ="groupe-nom" maxlength="40" autocomplete="off" placeholder="Nom du groupe" />
      <input class="amis-champ" data-champ="groupe-filtre" type="search" autocomplete="off" spellcheck="false" placeholder="Filtrer tes amis" />
      <div class="amis-liste" data-zone="creer-liste"></div>
      <div class="amis-fiche-pied">
        <span class="amis-dim" data-zone="creer-compte"></span>
        <button class="amis-btn amis-plein" data-act="creer">Créer le groupe</button>
      </div>`;
    el.querySelector('[data-champ="groupe-nom"]').value = cr.nom;
    el.querySelector('[data-champ="groupe-filtre"]').value = cr.filtre;
    rendreCreationListe();
  }

  function rendreCreationListe() {
    const el = zone('creer-liste');
    if (!el) return;
    const cr = state.creation;
    const f = cr.filtre.trim().toLowerCase();
    const amis = (state.snap?.friends || []).filter((a) => !f
      || [a.name, a.username, a.minecraft].some((v) => String(v || '').toLowerCase().includes(f)));
    el.innerHTML = amis.length
      ? amis.map((a) => `<label class="amis-ligne amis-case">
          <input type="checkbox" data-champ="groupe-membre" value="${esc(a.id)}"${cr.ids.has(a.id) ? ' checked' : ''} />
          <span class="amis-av-cadre">${avatar(a)}</span>
          <span class="amis-ligne-txt"><b>${esc(a.name)}</b><small>${esc(a.username)}</small></span>
        </label>`).join('')
      : vide(state.snap?.friends.length ? 'Aucun ami ne correspond' : 'Aucun ami pour le moment');
    const compte = zone('creer-compte');
    if (compte) compte.textContent = `${cr.ids.size} / ${MAX_MEMBRES - 1}`;
    const btn = state.root.querySelector('[data-act="creer"]');
    if (btn) btn.disabled = !cr.ids.size || cr.ids.size > MAX_MEMBRES - 1 || state.busy.has('creer');
  }

  async function creerGroupe() {
    const cr = state.creation;
    if (!cr.ids.size || state.busy.has('creer')) return;
    state.busy.add('creer');
    rendreCreationListe();
    try {
      const id = await api.groupCreate(cr.nom.trim(), [...cr.ids]);
      state.creation = { nom: '', filtre: '', ids: new Set() };
      state.error = null;
      state.tab = 'groupes';
      choisir('groupe', id);
    } catch (err) {
      state.error = message(err);
      rendreErreur();
    } finally {
      state.busy.delete('creer');
      rendreCreationListe();
    }
  }

  /* ------------------------------------------------------------- flottants */

  function rendreResultats() {
    const el = zone('resultats');
    const r = state.results;
    if (!r) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    if (r.error) {
      el.innerHTML = vide(r.error);
      return;
    }
    if (!r.length) {
      el.innerHTML = vide('Aucun joueur trouvé');
      return;
    }
    const droite = (u) => {
      if (u.relation === 'friend') return '<span class="amis-etiquette">Ami</span>';
      if (u.relation === 'outgoing') return '<span class="amis-etiquette">Envoyée</span>';
      if (u.relation === 'incoming') return `<span class="amis-actions">${bouton('demander', u.id, 'Accepter', 'amis-plein')}</span>`;
      return `<span class="amis-actions">${bouton('demander', u.id, 'Ajouter', 'amis-plein')}</span>`;
    };
    el.innerHTML = r.map((u) => ligneUtilisateur(u, {
      sous: u.minecraft ? `${u.username} · ${u.minecraft}` : u.username,
      droite: droite(u),
    })).join('');
  }

  function fermerFlottants() {
    let change = false;
    if (state.menu) { state.menu = false; change = true; }
    if (state.results) {
      state.results = null;
      rendreResultats();
    }
    if (change) rendreMoi();
    if (state.inviter) {
      state.inviter = false;
      rendreTete();
    }
    if (state.reglages) {
      state.reglages = false;
      rendreReglages();
    }
    if (state.chat.reagir || state.chat.supprimer || state.chat.menu) {
      state.chat.reagir = null;
      state.chat.supprimer = null;
      state.chat.menu = null;
      rendreFil();
    }
  }

  /* ------------------------------------------------------------- calques */

  /** Calque par-dessus la page, dans <body> : visionneuse d'images. */
  function calque(cls, html) {
    const el = document.createElement('div');
    el.className = `amis-calque ${cls}`;
    el.innerHTML = html;
    el.addEventListener('click', (e) => {
      if (e.target === el) fermerCalque(el);
      else clic(e);
    });
    document.body.appendChild(el);
    return el;
  }

  function fermerCalque(el) {
    if (!el || !el.isConnected) return;
    el.remove();
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (carte) {
      e.stopPropagation();
      const menu = carte.menu;
      if (menu) {
        carte.menu = false;
        rendreCarte();
      } else fermerCarte();
      return;
    }
    const calques = document.querySelectorAll('.amis-calque');
    const dernierCalque = calques[calques.length - 1];
    if (dernierCalque) {
      e.stopPropagation();
      fermerCalque(dernierCalque);
    }
  }, true);

  function voirImage(mid, i) {
    const m = trouverMessage(mid);
    const im = m?.images?.[i];
    const src = im && https(im.url);
    if (!src) return;
    const n = m.images.length;
    calque('amis-visionneuse', `
      <img src="${esc(src)}" alt="" referrerpolicy="no-referrer" />
      <div class="amis-calque-barre">
        <span>${esc(joueur(m.authorId).name)} · ${esc(complet(m.createdAt))}${n > 1 ? ` · ${i + 1}/${n}` : ''}</span>
        ${n > 1 ? `<button class="amis-btn amis-mini" data-act="voir-autre" data-mid="${m.id}" data-i="${(i - 1 + n) % n}">&#x2190;</button>
          <button class="amis-btn amis-mini" data-act="voir-autre" data-mid="${m.id}" data-i="${(i + 1) % n}">&#x2192;</button>` : ''}
        <button class="amis-btn amis-mini" data-act="lien" data-url="${esc(src)}">Ouvrir dans le navigateur</button>
        <button class="amis-btn amis-mini" data-act="calque-fermer">Fermer</button>
      </div>`);
  }

  /* ------------------------------------------------------------ transfert */

  /** Fenetre de transfert ouverte : message source, destinations cochees. */
  let transfert = null;

  /** Destinations : conversations (plus recentes d'abord), puis amis sans conversation. */
  function ciblesTransfert() {
    const out = [];
    const vus = new Set();
    for (const c of state.convs || []) {
      if (c.kind === 'direct') {
        const f = trouverAmi(c.friendId) || c.with || { name: titreConv(c) };
        vus.add(c.friendId);
        out.push({ cle: `c:${c.id}`, nom: f.name || titreConv(c), sous: f.username || '', av: avatar(f), q: [f.name, f.username, f.minecraft] });
      } else {
        const membres = (c.members || []).filter(Boolean);
        out.push({ cle: `c:${c.id}`, nom: c.name || 'Groupe', sous: `${membres.length} membre${membres.length > 1 ? 's' : ''}`, av: logoGroupe(c), q: [c.name, ...membres.map((m) => m.name)] });
      }
    }
    for (const f of state.snap?.friends || []) {
      if (!vus.has(f.id)) out.push({ cle: `a:${f.id}`, nom: f.name, sous: f.username || '', av: avatar(f), q: [f.name, f.username, f.minecraft] });
    }
    return out;
  }

  function ouvrirTransfert(mid) {
    const m = trouverMessage(mid);
    if (!transferable(m) || !state.chat.convId) return;
    const resume = m.text
      ? esc(String(m.text).slice(0, 140))
      : `<i class="amis-dim">${m.images.length > 1 ? `${m.images.length} images` : 'Image'}</i>`;
    const el = calque('amis-transfert', `
      <div class="amis-fenetre" role="dialog" aria-modal="true" aria-label="Transférer">
        <div class="amis-fenetre-tete">
          <b>Transférer</b>
          <button type="button" class="amis-btn amis-mini amis-icone" data-act="calque-fermer" title="Fermer" aria-label="Fermer">&#x2715;</button>
        </div>
        <input class="amis-champ" data-tr="filtre" type="search" autocomplete="off" spellcheck="false" placeholder="Rechercher" aria-label="Rechercher" />
        <div class="amis-liste amis-tr-liste" data-tr="liste" role="listbox" aria-multiselectable="true"></div>
        <div class="amis-tr-apercu">${picto('transferer')}<span>${resume}${m.text && m.images?.length ? ` <i class="amis-dim">+ ${m.images.length} image${m.images.length > 1 ? 's' : ''}</i>` : ''}</span></div>
        <input class="amis-champ" data-tr="texte" maxlength="${MAX_TEXTE}" autocomplete="off" placeholder="Message (facultatif)" aria-label="Message" />
        <div class="amis-fenetre-pied">
          <span class="amis-danger-txt" data-tr="erreur"></span>
          <button type="button" class="amis-btn amis-plein" data-act="tr-envoyer" disabled>Envoyer</button>
        </div>
      </div>`);
    transfert = { el, mid, source: state.chat.convId, sel: new Set(), filtre: '', envoi: false, erreur: '' };
    el.addEventListener('input', (e) => {
      if (e.target.dataset.tr === 'filtre') {
        transfert.filtre = e.target.value;
        rendreTransfert();
      }
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.dataset.tr === 'texte') {
        e.preventDefault();
        envoyerTransfert();
      }
    });
    rendreTransfert();
    el.querySelector('[data-tr="filtre"]').focus();
  }

  function rendreTransfert() {
    const t = transfert;
    if (!t || !t.el.isConnected) return;
    const f = t.filtre.trim().toLowerCase();
    const cibles = ciblesTransfert().filter((c) => !f || c.q.some((v) => String(v || '').toLowerCase().includes(f)));
    const plein = t.sel.size >= MAX_TRANSFERT;
    t.el.querySelector('[data-tr="liste"]').innerHTML = cibles.length
      ? cibles.map((c) => {
        const pris = t.sel.has(c.cle);
        return `<button type="button" class="amis-ligne amis-tr-ligne${pris ? ' actif' : ''}" role="option" aria-selected="${pris}" data-act="tr-cible" data-id="${esc(c.cle)}"${!pris && plein ? ' disabled' : ''}>
          <span class="amis-av-cadre">${c.av}</span>
          <span class="amis-ligne-txt"><b>${esc(c.nom)}</b><small>${esc(c.sous)}</small></span>
          <i class="amis-coche${pris ? ' on' : ''}" aria-hidden="true"></i>
        </button>`;
      }).join('')
      : vide('Aucune conversation');
    const btn = t.el.querySelector('[data-act="tr-envoyer"]');
    btn.disabled = !t.sel.size || t.envoi;
    btn.textContent = t.envoi ? 'Envoi' : t.sel.size > 1 ? `Envoyer (${t.sel.size})` : 'Envoyer';
    t.el.querySelector('[data-tr="erreur"]').textContent = t.erreur || '';
  }

  /** Envoi vers chaque destination ; le HUB verifie l'acces au message d'origine et a la cible. */
  async function envoyerTransfert() {
    const t = transfert;
    if (!t || t.envoi || !t.sel.size) return;
    const texte = t.el.querySelector('[data-tr="texte"]').value.trim();
    t.envoi = true;
    t.erreur = '';
    rendreTransfert();
    const rates = [];
    for (const cle of [...t.sel]) {
      try {
        let conv = cle.startsWith('c:') ? cle.slice(2) : directDe(cle.slice(2))?.id;
        if (!conv) conv = await api.chatOpen(cle.slice(2));
        const res = await api.chatForward(conv, t.source, t.mid, texte);
        if (conv === state.chat.convId) for (const r of res || []) integrer(state.chat, r);
        t.sel.delete(cle);
      } catch (err) {
        rates.push(message(err));
      }
    }
    t.envoi = false;
    sonderChat();
    rendreFil();
    if (rates.length) {
      t.erreur = rates[0];
      rendreTransfert();
      return;
    }
    fermerCalque(t.el);
    transfert = null;
  }

  /* ------------------------------------------------------ carte de profil */

  /** Carte ouverte : `{ el, id, info, charge, erreur, confirmer, menu }`. */
  let carte = null;
  const cartesVues = new Map();
  const CARTE_FRAICHE_MS = 60 * 1000;

  /** Couleur de banniere a defaut d'image : stable pour un meme joueur. */
  function couleurDe(id) {
    let h = 0;
    for (const c of String(id || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }

  /** Ce qu'on sait deja du joueur (ami, membre, auteur), complete par la reponse du HUB. */
  function donneesCarte() {
    const id = carte.id;
    const me = state.snap?.me;
    const moi = id === moiId();
    const ami = trouverAmi(id);
    const base = moi && me
      ? { ...me, status: me.mode === 'invisible' ? 'offline' : me.mode || 'online' }
      : ami || joueur(id);
    const u = { ...base, ...(carte.info || {}) };
    u.id = id;
    if (moi) u.relation = 'self';
    else if (!carte.info) u.relation = ami ? 'friend' : null;
    return u;
  }

  function ouvrirCarte(id, ancre) {
    if (!id) return;
    // Position lue avant la fermeture : l'ancre peut etre dans la carte precedente (amis en commun).
    const rect = ancre?.getBoundingClientRect?.() || null;
    fermerCarte();
    const el = document.createElement('div');
    el.className = 'amis-pcarte';
    el.setAttribute('role', 'dialog');
    el.tabIndex = -1;
    el.addEventListener('click', clic);
    el.addEventListener('keydown', toucheCarte);
    document.body.appendChild(el);
    const vu = cartesVues.get(id);
    carte = { el, id, info: vu ? vu.info : null, charge: !vu || Date.now() - vu.at > CARTE_FRAICHE_MS, erreur: '', confirmer: false, menu: false, ancre: rect };
    rendreCarte();
    el.focus({ preventScroll: true });
    if (carte.charge) chargerCarte(id);
  }

  async function chargerCarte(id) {
    try {
      const info = await api.playerCard(id);
      cartesVues.set(id, { at: Date.now(), info });
      if (carte?.id !== id) return;
      carte.info = info;
      carte.erreur = '';
    } catch {
      // Profil refuse ou HUB injoignable : la carte garde ce que la page sait deja.
      if (carte?.id !== id) return;
    }
    carte.charge = false;
    rendreCarte();
  }

  function fermerCarte() {
    if (!carte) return;
    carte.el.remove();
    carte = null;
  }

  function rendreCarte() {
    if (!carte || !carte.el.isConnected) return;
    const el = carte.el;
    const u = donneesCarte();
    const st = statutDe(u);
    const moi = u.relation === 'self';
    const ami = u.relation === 'friend';
    const pseudo = u.username || u.name || '';
    // Un rendu arrive pendant la saisie (reponse du HUB) : le texte et le focus restent.
    const champAvant = el.querySelector('[data-pc="message"]');
    const saisi = champAvant ? champAvant.value : '';
    const avaitFocus = champAvant && document.activeElement === champAvant;
    const occupe = state.busy.has(`carte:${carte.id}`) ? ' disabled' : '';

    const petit = (act, pic, label, extra = '') =>
      `<button type="button" class="amis-pc-btn" data-act="${act}" data-uid="${esc(carte.id)}" title="${esc(label)}" aria-label="${esc(label)}"${extra}>${picto(pic)}</button>`;
    let relation = '';
    if (ami) {
      relation = carte.confirmer
        ? `<button type="button" class="amis-pc-btn amis-pc-texte amis-danger" data-act="pc-retirer" data-uid="${esc(carte.id)}"${occupe}>Confirmer le retrait</button>`
        : petit('pc-retirer', 'retirer', 'Retirer des amis', occupe);
    } else if (!moi && u.relation === 'outgoing') {
      relation = petit('pc-ajouter', 'attente', 'Demande envoyée', ' disabled');
    } else if (!moi) {
      relation = petit('pc-ajouter', 'ajouter', u.relation === 'incoming' ? 'Accepter la demande' : 'Ajouter en ami', occupe);
    }
    const boutons = `
      ${ami ? petit('pc-message', 'message', 'Message') : ''}
      ${relation}
      ${petit('pc-plus', 'plus', 'Plus', ` aria-haspopup="menu" aria-expanded="${carte.menu}"`)}
      ${carte.menu ? `<div class="amis-menu amis-menu-droite amis-pc-menu" role="menu">
        <button type="button" class="amis-menu-item" role="menuitem" data-act="pc-copier" data-uid="${esc(carte.id)}">${picto('copier')}<span>Copier le pseudo</span></button>
      </div>` : ''}`;

    const grand = { ...u, logo: undefined, avatar: https(u.avatarUrl) || u.avatar };
    const perso = st !== 'offline' && u.customStatus ? u.customStatus : '';
    let partie = '';
    if (u.playing) {
      const depuis = u.playing.since ? duree(u.playing.since) : '';
      partie = `<div class="amis-pc-section">
        <div class="amis-titre">En jeu</div>
        <div class="amis-pc-partie">
          <span class="amis-pc-partie-txt"><b>${esc(u.playing.name || 'Serveur privé')}</b>${depuis ? `<small>Depuis ${esc(depuis)}</small>` : ''}</span>
          ${u.playing.joinable && u.playing.instance && !moi ? `<button type="button" class="amis-btn amis-mini amis-plein" data-act="rejoindre" data-instance="${esc(u.playing.instance)}">Rejoindre</button>` : ''}
        </div>
      </div>`;
    }
    const communs = carte.info?.mutualFriends;
    const amisCommuns = communs && communs.count > 0
      ? `<div class="amis-pc-section">
          <div class="amis-titre">${communs.count} ami${communs.count > 1 ? 's' : ''} en commun</div>
          <div class="amis-pc-communs">${communs.users.map((x) => `<button type="button" class="amis-av-btn" data-act="carte" data-uid="${esc(x.id)}" title="${esc(x.name)}" aria-label="${esc(`Profil de ${x.name}`)}">${avatar(x, 'amis-av-mini')}</button>`).join('')}${
            communs.count > communs.users.length ? `<span class="amis-dim">+${communs.count - communs.users.length}</span>` : ''}</div>
        </div>`
      : '';
    const serveurs = carte.info?.mutualServers?.length && !moi
      ? `<div class="amis-pc-section">
          <div class="amis-titre">Serveurs en commun</div>
          <div class="amis-pc-serveurs">${carte.info.mutualServers.map((s) => `<span class="amis-etiquette">${esc(s.name)}</span>`).join('')}</div>
        </div>`
      : '';
    const depuis = ami && u.friendsSince ? `<div class="amis-pc-section"><div class="amis-titre">Amis depuis</div><span>${esc(date(u.friendsSince))}</span></div>` : '';

    el.setAttribute('aria-label', `Profil de ${u.name || pseudo}`);
    el.innerHTML = `
      <div class="amis-pc-banniere"></div>
      <div class="amis-pc-boutons">${boutons}</div>
      <span class="amis-av-cadre amis-pc-av">${avatar(grand, 'amis-av-grand')}<i class="amis-pastille" data-statut="${esc(st)}" title="${esc(STATUTS[st])}"></i></span>
      <div class="amis-pc-corps">
        <div class="amis-pc-nom"><b>${esc(u.name || pseudo)}</b>${insigne(u)}</div>
        <small class="amis-pc-pseudo">${esc(pseudo)}${u.minecraft ? ` · ${esc(u.minecraft)}` : ''}</small>
        <span class="amis-pc-statut"><i class="amis-pastille amis-pastille-ligne" data-statut="${esc(st)}"></i>${esc(perso || STATUTS[st])}</span>
        ${u.bio ? `<p class="amis-bio amis-pc-bio">${esc(u.bio)}</p>` : ''}
        ${partie}${amisCommuns}${serveurs}${depuis}
        ${carte.charge && !carte.info ? '<span class="amis-dim amis-pc-charge">…</span>' : ''}
        ${carte.erreur ? `<span class="amis-danger-txt">${esc(carte.erreur)}</span>` : ''}
      </div>
      ${ami ? `<div class="amis-pc-saisie"><input class="amis-champ" data-pc="message" maxlength="${MAX_TEXTE}" autocomplete="off" spellcheck="true"
        placeholder="${esc(`Envoyer un message à @${pseudo}`)}" aria-label="${esc(`Envoyer un message à @${pseudo}`)}" /></div>` : ''}`;

    const banniere = el.querySelector('.amis-pc-banniere');
    banniere.style.setProperty('--pc-couleur', couleurDe(carte.id));
    poserBanniere(banniere, u.bannerUrl);
    banniere.classList.toggle('vide', !https(u.bannerUrl));
    const champ = el.querySelector('[data-pc="message"]');
    if (champ && saisi) champ.value = saisi;
    if (champ && avaitFocus) champ.focus();
    placerCarte();
  }

  /** Pres du clic : a droite de l'element, sinon a gauche, toujours dans la fenetre. */
  function placerCarte() {
    if (!carte) return;
    const el = carte.el;
    const a = carte.ancre;
    const l = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let x = a ? a.right + 10 : (vw - l) / 2;
    let y = a ? a.top : (vh - h) / 2;
    if (a && x + l > vw - 8) x = a.left - l - 10;
    x = Math.max(8, Math.min(x, vw - l - 8));
    y = Math.max(8, Math.min(y, vh - h - 8));
    el.style.setProperty('left', `${Math.round(x)}px`);
    el.style.setProperty('top', `${Math.round(y)}px`);
  }

  function toucheCarte(e) {
    if (e.key === 'Enter' && e.target.dataset?.pc === 'message' && !e.isComposing) {
      e.preventDefault();
      const texte = e.target.value.trim();
      if (!texte || !carte) return;
      const id = carte.id;
      fermerCarte();
      ouvrirConversation(id);
      envoyer({ texte, pieces: [], reponse: null });
    }
  }

  /** Bascule sur la conversation directe avec un ami (creee au premier envoi). */
  function ouvrirConversation(id) {
    state.tab = 'amis';
    choisir('ami', id);
  }

  /** Actions de la carte : message, ajout, retrait (deux clics), copie du pseudo. */
  async function actionCarte(act) {
    if (!carte) return;
    const id = carte.id;
    const u = donneesCarte();
    if (act === 'pc-plus') {
      carte.menu = !carte.menu;
      rendreCarte();
      return;
    }
    if (act === 'pc-copier') {
      carte.menu = false;
      navigator.clipboard?.writeText(u.username || u.name || '').catch(() => {});
      rendreCarte();
      return;
    }
    if (act === 'pc-message') {
      fermerCarte();
      ouvrirConversation(id);
      state.root?.querySelector('[data-champ="message"]')?.focus();
      return;
    }
    if (act === 'pc-retirer' && !carte.confirmer) {
      carte.confirmer = true;
      rendreCarte();
      return;
    }
    const cle = `carte:${id}`;
    if (state.busy.has(cle)) return;
    state.busy.add(cle);
    rendreCarte();
    try {
      if (act === 'pc-ajouter') {
        const r = await api.friendsRequest(id);
        if (carte?.id === id) carte.info = { ...(carte.info || {}), relation: r === 'friends' ? 'friend' : 'outgoing' };
      } else if (act === 'pc-retirer') {
        await api.friendsRemove(id);
        if (carte?.id === id) {
          carte.info = { ...(carte.info || {}), relation: null };
          carte.confirmer = false;
        }
        if (state.vue === 'ami' && state.selected === id) choisir(null, null);
      }
      cartesVues.delete(id);
      state.error = null;
    } catch (err) {
      state.error = message(err);
      if (carte?.id === id) carte.erreur = state.error;
    } finally {
      state.busy.delete(cle);
    }
    rendreErreur();
    rendreCarte();
    await charger();
    rendreCarte();
    sonderChat();
  }

  // Clic hors de la carte : elle se ferme (pointerdown, pour qu'un clic sur un autre joueur en rouvre une).
  document.addEventListener('pointerdown', (e) => {
    if (carte && !carte.el.contains(e.target)) fermerCarte();
  }, true);
  window.addEventListener('resize', fermerCarte);

  /* --------------------------------------------------------- pieces jointes */

  const lireApercu = (file) => new Promise((ok) => {
    const r = new FileReader();
    r.onload = () => ok(typeof r.result === 'string' ? r.result : null);
    r.onerror = () => ok(null);
    r.readAsDataURL(file);
  });

  /** Fichiers colles, deposes ou choisis : images seulement, verifiees encore par le HUB. */
  async function ajouterFichiers(liste) {
    const chat = state.chat;
    if (!chat.cle) return;
    const fichiers = [...(liste || [])].filter((f) => f && TYPES_IMAGE.includes(f.type));
    if (!fichiers.length) {
      if ((liste || []).length) {
        state.error = 'Format refusé : png, jpg, webp ou gif';
        rendreErreur();
      }
      return;
    }
    for (const f of fichiers) {
      if (chat.pieces.length >= MAX_PIECES) break;
      if (f.size > MAX_PIECE) {
        state.error = 'Image trop lourde';
        rendreErreur();
        continue;
      }
      const data = new Uint8Array(await f.arrayBuffer());
      // Apercu en data: (la politique de la page refuse blob:) ; les tres grosses images s'en passent.
      const apercu = f.size <= 12 * 1024 * 1024 ? await lireApercu(f) : null;
      chat.pieces.push({ cle: `${Date.now()}-${Math.random()}`, data, apercu });
    }
    if (chat === state.chat) {
      rendrePieces();
      state.root.querySelector('[data-champ="message"]')?.focus();
    }
  }

  function coller(e) {
    if (e.target.dataset?.champ !== 'message') return;
    const fichiers = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!fichiers.length) return;
    e.preventDefault();
    ajouterFichiers(fichiers);
  }

  const porteFichiers = (e) => [...(e.dataTransfer?.types || [])].includes('Files');

  function survolDepot(e) {
    const fiche = zone('fiche');
    if (!porteFichiers(e) || !state.chat.cle || !fiche?.contains(e.target)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    fiche.classList.add('amis-depot');
  }

  function deposer(e) {
    const fiche = zone('fiche');
    fiche?.classList.remove('amis-depot');
    if (!porteFichiers(e) || !state.chat.cle || !fiche?.contains(e.target)) return;
    e.preventDefault();
    ajouterFichiers(e.dataTransfer.files);
  }

  /* ---------------------------------------------------------- evenements */

  function enregistrerStatut(valeur) {
    const me = state.snap?.me;
    if (!me) return;
    const v = valeur.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (v === (me.customStatus || '')) return;
    me.customStatus = v || null;
    agir('statut', () => api.friendsPresence({ customStatus: v || null }));
  }

  function viderChamp(champ) {
    champ.value = '';
    state.brouillons.delete(state.chat.cle);
    ajusterChamp(champ);
  }

  function envoyerChamp() {
    const champ = state.root.querySelector('[data-champ="message"]');
    if (!champ) return;
    const chat = state.chat;
    const t = champ.value.trim();
    if (chat.edition) {
      const id = chat.edition;
      const m = trouverMessage(id);
      chat.edition = null;
      viderChamp(champ);
      rendreContexte();
      if (m && (t !== (m.text || '')) && (t || m.images?.length || m.card)) modifier(id, t);
      else if (m && !t && !m.images?.length && !m.card) {
        chat.supprimer = id;
        rendreFil();
      } else rendreFil();
      return;
    }
    if (!t && !chat.pieces.length) return;
    const envoi = { texte: t, pieces: chat.pieces, reponse: chat.reponse };
    chat.pieces = [];
    chat.reponse = null;
    viderChamp(champ);
    rendrePieces();
    rendreContexte();
    envoyer(envoi);
  }

  function commencerEdition(id) {
    const m = trouverMessage(id);
    const champ = state.root.querySelector('[data-champ="message"]');
    if (!m || !champ || m.authorId !== moiId() || m.deleted || estTransfere(m)) return;
    state.chat.edition = id;
    state.chat.reponse = null;
    champ.value = m.text || '';
    ajusterChamp(champ);
    champ.focus();
    champ.setSelectionRange(champ.value.length, champ.value.length);
    rendreContexte();
    rendreFil();
  }

  function annulerContexte() {
    const chat = state.chat;
    if (chat.edition) {
      chat.edition = null;
      const champ = state.root.querySelector('[data-champ="message"]');
      if (champ) viderChamp(champ);
    }
    chat.reponse = null;
    rendreContexte();
    rendreFil();
  }

  /** Signale la frappe au HUB, au plus toutes les 4 s. */
  function signalerFrappe(texte) {
    const chat = state.chat;
    if (!chat.convId || !texte.trim() || chat.edition) return;
    if (Date.now() - chat.frappe < FRAPPE_MS) return;
    chat.frappe = Date.now();
    api.chatTyping(chat.convId).catch(() => {});
  }

  function allerA(mid) {
    const el = zone('fil')?.querySelector(`.amis-msg[data-mid="${Number(mid)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('eclair');
    setTimeout(() => el.classList.remove('eclair'), 1400);
  }

  function validerNom() {
    const champ = state.root.querySelector('[data-champ="nom-groupe"]');
    const nom = (champ?.value || '').replace(/\s+/g, ' ').trim();
    const id = state.groupe;
    state.renommer = false;
    const b = state.logoBrouillon;
    state.logoBrouillon = null;
    const actuel = trouverConv(id)?.logo || {};
    if (b?.fichier) changerLogo({}, b.fichier);
    else if (b && ((b.color || null) !== (actuel.color || null) || (b.icon || null) !== (actuel.icon || null) || (!b.image && actuel.image))) {
      changerLogo({ color: b.color || null, icon: b.icon || null });
    }
    if (!nom || nom === trouverConv(id)?.name) {
      rendreTete();
      return;
    }
    const c = trouverConv(id);
    if (c) c.name = nom;
    rendreTete();
    agir(`renommer:${id}`, async () => {
      await api.groupRename(id, nom);
      sonderChat();
    });
  }

  function clic(e) {
    const chat = state.chat;
    // Clic ailleurs que dans la barre d'outils : son menu et le selecteur se referment.
    if ((chat.menu || chat.reagir) && !e.target.closest('.amis-outils')) {
      chat.menu = null;
      chat.reagir = null;
      chat.supprimer = null;
      rendreFil();
    }
    const cible = e.target.closest('[data-act]');
    if (!cible || cible.disabled) return;
    const dansCalque = cible.closest('.amis-calque, .amis-pcarte');
    if (!dansCalque && !state.root.contains(cible)) return;
    const id = cible.dataset.id;
    const mid = Number(cible.dataset.mid);
    switch (cible.dataset.act) {
      case 'carte':
        ouvrirCarte(cible.dataset.uid, cible);
        break;
      case 'pc-message':
      case 'pc-ajouter':
      case 'pc-retirer':
      case 'pc-plus':
      case 'pc-copier':
        actionCarte(cible.dataset.act);
        break;
      case 'menu-msg':
        chat.menu = chat.menu === mid ? null : mid;
        chat.reagir = null;
        chat.supprimer = null;
        rendreFil();
        // Ouvert au clavier : le focus entre dans le menu.
        if (chat.menu && e.detail === 0) zone('fil')?.querySelector('.amis-menu-msg button:not(:disabled)')?.focus();
        break;
      case 'copier': {
        const m = trouverMessage(mid);
        chat.menu = null;
        rendreFil();
        if (m?.text) navigator.clipboard?.writeText(m.text).catch(() => {});
        break;
      }
      case 'transferer':
        chat.menu = null;
        chat.reagir = null;
        rendreFil();
        ouvrirTransfert(mid);
        break;
      case 'tr-cible': {
        const t = transfert;
        if (!t) break;
        if (t.sel.has(id)) t.sel.delete(id);
        else if (t.sel.size < MAX_TRANSFERT) t.sel.add(id);
        t.erreur = '';
        rendreTransfert();
        t.el.querySelector(`[data-act="tr-cible"][data-id="${CSS.escape(id)}"]`)?.focus();
        break;
      }
      case 'tr-envoyer':
        envoyerTransfert();
        break;
      case 'chercher-ami':
        state.root.querySelector('[data-champ="ajout"]').focus();
        break;
      case 'actualiser':
        charger();
        sonderChat();
        chargerPartie();
        if (state.tab === 'suggestions') chargerSuggestions();
        break;
      case 'reglages':
        state.reglages = !state.reglages;
        rendreReglages();
        break;
      case 'reglage': {
        const cle = cible.dataset.cle;
        const val = cible.dataset.val;
        if (!REGLAGES[cle] || !REGLAGES[cle].choix.some(([v]) => v === val)) break;
        // Affichage immediat ; le HUB fait foi au prochain instantane.
        if (state.snap?.me) state.snap.me.privacy = { ...(state.snap.me.privacy || {}), [cle]: val };
        agir('reglage', () => api.friendsPresence({ [cle]: val }));
        break;
      }
      case 'groupe-accepter':
        agir(`groupe-accepter:${id}`, async () => {
          await api.groupRespond(id, 'accept');
          state.invites = state.invites.filter((i) => i.id !== id);
          state.tab = 'groupes';
          choisir('groupe', id);
          sonderChat();
        });
        break;
      case 'groupe-refuser':
        agir(`groupe-refuser:${id}`, async () => {
          await api.groupRespond(id, 'decline');
          state.invites = state.invites.filter((i) => i.id !== id);
          sonderChat();
        });
        break;
      case 'menu-statut':
        state.menu = !state.menu;
        rendreMoi();
        break;
      case 'mode': {
        const mode = cible.dataset.mode;
        state.menu = false;
        if (state.snap?.me) state.snap.me.mode = mode;
        agir('mode', () => api.friendsPresence({ mode }));
        break;
      }
      case 'onglet':
        state.tab = cible.dataset.tab;
        if (state.tab === 'suggestions' && state.suggestions === null) chargerSuggestions();
        rendre();
        break;
      case 'choisir':
        choisir('ami', id);
        break;
      case 'choisir-groupe':
        choisir('groupe', id);
        break;
      case 'nouveau-groupe':
        choisir('creer', null);
        break;
      case 'creer-annuler':
        choisir(null, null);
        break;
      case 'creer':
        creerGroupe();
        break;
      case 'envoyer':
        envoyerChamp();
        break;
      case 'reessayer': {
        const p = chat.pending.find((x) => x.tmp === id);
        if (!p) break;
        chat.pending = chat.pending.filter((x) => x !== p);
        envoyer(p.envoi);
        break;
      }
      case 'abandonner':
        chat.pending = chat.pending.filter((x) => x.tmp !== id);
        rendreFil(true);
        break;
      case 'joindre':
        state.root.querySelector('[data-champ="fichiers"]')?.click();
        break;
      case 'piece-retirer':
        chat.pieces = chat.pieces.filter((p) => p.cle !== id);
        rendrePieces();
        break;
      case 'captures':
        if (chat.captures) {
          chat.captures = null;
          rendreCaptures();
        } else ouvrirCaptures(chat.captures?.instance || null);
        break;
      case 'capture': {
        const c = chat.captures;
        if (!c || !c.instance) break;
        if (c.sel.has(id)) c.sel.delete(id);
        else if (c.sel.size < MAX_PAR_MESSAGE) c.sel.add(id);
        rendreCaptures();
        break;
      }
      case 'captures-envoyer':
        envoyerCaptures();
        break;
      case 'captures-plus':
        if (chat.captures?.instance) ouvrirCaptures(chat.captures.instance, (chat.captures.limite || 48) + 48);
        break;
      case 'captures-dossier':
        if (chat.captures?.instance) api.openGameDir(chat.captures.instance, 'screenshots');
        break;
      case 'partie':
        if (state.maPartie) envoyer({ texte: '', partie: state.maPartie.id, reponse: null });
        break;
      case 'reagir':
        chat.reagir = chat.reagir === mid ? null : mid;
        chat.supprimer = null;
        chat.menu = null;
        rendreFil();
        if (chat.reagir && e.detail === 0) zone('fil')?.querySelector('.amis-emojis button')?.focus();
        break;
      case 'reac':
        chat.reagir = null;
        reagir(mid, cible.dataset.e);
        break;
      case 'repondre':
        chat.menu = null;
        chat.reponse = mid;
        chat.edition = null;
        rendreContexte();
        rendreFil();
        state.root.querySelector('[data-champ="message"]')?.focus();
        break;
      case 'modifier':
        chat.menu = null;
        commencerEdition(mid);
        break;
      case 'supprimer':
        // Deux clics dans le menu : le premier change le libelle en confirmation.
        if (chat.supprimer !== mid) {
          chat.supprimer = mid;
          chat.reagir = null;
          rendreFil();
          if (e.detail === 0) zone('fil')?.querySelector('.amis-menu-msg [data-act="supprimer"]')?.focus();
          return;
        }
        chat.supprimer = null;
        chat.menu = null;
        supprimer(mid);
        break;
      case 'contexte-fermer':
        annulerContexte();
        break;
      case 'aller':
        allerA(mid);
        break;
      case 'lien':
        ouvrirLien(cible.dataset.url);
        break;
      case 'voir':
        voirImage(mid, Number(cible.dataset.i) || 0);
        break;
      case 'voir-autre':
        cible.closest('.amis-calque')?.remove();
        voirImage(mid, Number(cible.dataset.i) || 0);
        break;
      case 'calque-fermer':
        fermerCalque(cible.closest('.amis-calque'));
        break;
      case 'membres':
        state.membres = !state.membres;
        rendreTete();
        rendreMembres();
        break;
      case 'inviter-menu':
        state.inviter = !state.inviter;
        rendreTete();
        break;
      case 'inviter': {
        const g = state.groupe;
        state.inviter = false;
        agir(`inviter:${id}`, async () => {
          await api.groupInvite(g, id);
          sonderChat();
        });
        break;
      }
      case 'profil':
        state.profil = !state.profil;
        rendreTete();
        break;
      case 'logo-couleur':
        changerLogo({ color: cible.dataset.val });
        break;
      case 'logo-icone':
        changerLogo({ icon: cible.dataset.val || null });
        break;
      case 'logo-image':
        state.root.querySelector('[data-champ="logo-fichier"]')?.click();
        break;
      case 'renommer':
        state.renommer = true;
        state.logoBrouillon = null;
        rendreTete();
        break;
      case 'renommer-ok':
        validerNom();
        break;
      case 'renommer-annuler':
        state.renommer = false;
        state.logoBrouillon = null;
        rendreTete();
        rendreLogoEdition();
        break;
      case 'quitter': {
        const g = state.groupe;
        // Deux clics : on ne revient dans un groupe que sur invitation.
        if (state.confirmLeave !== g) {
          state.confirmLeave = g;
          rendreTete();
          return;
        }
        state.confirmLeave = null;
        agir(`quitter:${g}`, async () => {
          await api.groupLeave(g);
          state.convs = (state.convs || []).filter((c) => c.id !== g);
          choisir(null, null);
          sonderChat();
        });
        break;
      }
      case 'demander':
        agir(`demander:${id}`, async () => {
          await api.friendsRequest(id);
          // La personne quitte les suggestions et la recherche se met a jour.
          if (state.suggestions) state.suggestions = state.suggestions.filter((u) => u.id !== id);
          if (Array.isArray(state.results)) {
            state.results = state.results.map((u) => (u.id === id ? { ...u, relation: u.relation === 'incoming' ? 'friend' : 'outgoing' } : u));
            rendreResultats();
          }
        });
        break;
      case 'accepter':
        agir(`accepter:${id}`, () => api.friendsRespond(id, 'accept'));
        break;
      case 'refuser':
        agir(`refuser:${id}`, () => api.friendsRespond(id, 'decline'));
        break;
      case 'annuler':
        agir(`annuler:${id}`, () => api.friendsCancel(id));
        break;
      case 'retirer':
        // Deux clics : un retrait par megarde se rattrape mal (il faut redemander).
        if (state.confirmRemove !== id) {
          state.confirmRemove = id;
          rendreTete();
          return;
        }
        state.confirmRemove = null;
        agir(`retirer:${id}`, async () => {
          await api.friendsRemove(id);
          state.selected = null;
          choisir(null, null);
          sonderChat();
        });
        break;
      case 'rejoindre':
        rejoindre(cible.dataset.instance);
        break;
      default:
    }
  }

  /**
   * Rejoindre : l'interface principale peut s'en charger en ecoutant
   * l'evenement « hub-amis:rejoindre » (et en appelant preventDefault) ; sinon
   * on choisit l'instance et on lance le jeu directement.
   */
  async function rejoindre(instance) {
    if (!instance) return;
    const ev = new CustomEvent('hub-amis:rejoindre', { detail: { instance }, cancelable: true });
    if (!window.dispatchEvent(ev)) return;
    try {
      await api.selectInstance(instance);
      const res = await api.play({ id: instance });
      if (res && res.ok === false) state.error = res.guide?.title || 'Lancement impossible';
    } catch (err) {
      state.error = message(err);
    }
    rendreErreur();
  }

  function saisie(e) {
    const champ = e.target.dataset.champ;
    if (champ === 'ajout') rechercher(e.target.value);
    else if (champ === 'filtre') {
      state.filter = e.target.value;
      rendreListe();
    } else if (champ === 'message') {
      if (!state.chat.edition) state.brouillons.set(state.chat.cle, e.target.value);
      ajusterChamp(e.target);
      signalerFrappe(e.target.value);
    } else if (champ === 'groupe-nom') {
      state.creation.nom = e.target.value;
    } else if (champ === 'groupe-filtre') {
      state.creation.filtre = e.target.value;
      rendreCreationListe();
    }
  }

  function changement(e) {
    const champ = e.target.dataset?.champ;
    if (champ === 'fichiers') {
      ajouterFichiers(e.target.files);
      e.target.value = '';
      return;
    }
    if (champ === 'logo-couleur') {
      if (/^#[0-9a-f]{6}$/i.test(e.target.value)) changerLogo({ color: e.target.value.toLowerCase() });
      return;
    }
    if (champ === 'logo-fichier') {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f || !TYPES_IMAGE.includes(f.type)) return;
      if (f.size > 4 * 1024 * 1024) {
        state.error = 'Image trop lourde (4 Mo au plus)';
        rendreErreur();
        return;
      }
      f.arrayBuffer().then((b) => changerLogo({}, new Uint8Array(b)));
      return;
    }
    if (champ === 'captures-serveur') {
      ouvrirCaptures(e.target.value);
      return;
    }
    if (champ !== 'groupe-membre') return;
    const ids = state.creation.ids;
    if (e.target.checked) ids.add(e.target.value);
    else ids.delete(e.target.value);
    rendreCreationListe();
  }

  function touche(e) {
    const champ = e.target.dataset?.champ;
    if (e.key === 'Escape') {
      if (champ === 'ajout') {
        e.target.value = '';
        rechercher('');
      }
      if (champ === 'nom-groupe') {
        state.renommer = false;
        state.logoBrouillon = null;
        rendreTete();
        rendreLogoEdition();
      }
      if (champ === 'message' && (state.chat.edition || state.chat.reponse)) annulerContexte();
      if (state.chat.captures) {
        state.chat.captures = null;
        rendreCaptures();
      }
      fermerFlottants();
    }
    if (e.key === 'Enter' && champ === 'statut') {
      e.preventDefault();
      e.target.blur();
    }
    if (e.key === 'Enter' && champ === 'nom-groupe') {
      e.preventDefault();
      validerNom();
    }
    // Fleche haut dans un champ vide : modifier son dernier message, comme sur Discord.
    if (e.key === 'ArrowUp' && champ === 'message' && !e.target.value && !state.chat.edition) {
      const m = [...state.chat.messages].reverse().find((x) => x.kind === 'text' && x.authorId === moiId() && !x.deleted && x.text && !estTransfere(x));
      if (m) {
        e.preventDefault();
        commencerEdition(m.id);
      }
    }
    // Entree envoie, Maj+Entree passe a la ligne ; pas pendant une composition (accents, IME).
    if (e.key === 'Enter' && champ === 'message' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      envoyerChamp();
    }
  }

  /* ------------------------------------------------------------- sondage */

  /** 20 s page ouverte et visible, 60 s sinon : la pastille suit les demandes meme page fermee. */
  function sonder() {
    clearTimeout(state.timer);
    const d = state.open && document.visibilityState === 'visible' ? POLL_MS : SNAP_LENT_MS;
    state.timer = setTimeout(async () => {
      await charger();
      sonder();
    }, d);
  }

  document.addEventListener('visibilitychange', () => {
    if (state.open && document.visibilityState === 'visible') {
      charger();
      sonderChat();
    }
  });
  // Retour sur la fenetre : la conversation ouverte se met a jour (et se marque lue) tout de suite.
  window.addEventListener('focus', () => {
    if (sousLesYeux() && state.chat.convId) sonderChat();
    if (sousLesYeux() && state.chat.cle) chargerPartie();
  });

  // La messagerie sonde aussi page fermee : non lus de la barre laterale et notifications.
  chatTimer = setTimeout(sonderChat, 3000);
  state.timer = setTimeout(() => {
    if (state.snap === null) charger();
    sonder();
  }, 4000);

  /* -------------------------------------------------------------- public */

  function mount(container) {
    if (!(container instanceof HTMLElement)) throw new Error('hubAmis.mount attend un element');
    if (state.root === container) return;
    state.root = container;
    squelette();
    container.hidden = !state.open;
    rendre();
  }

  function open() {
    // Sans conteneur fourni, la page s'ouvre en panneau par-dessus le launcher.
    if (!state.root) {
      const div = document.createElement('div');
      div.className = 'amis-panneau';
      document.body.appendChild(div);
      mount(div);
    }
    state.open = true;
    state.root.hidden = false;
    charger();
    sonder();
    sonderChat();
    chargerPartie();
  }

  function close() {
    state.open = false;
    sonder();
    fermerFlottants();
    fermerCarte();
    if (state.root) state.root.hidden = true;
    // Retour au rythme lent : rien n'est plus sous les yeux.
    sonderChat();
  }

  window.hubAmis = { mount, open, close };
})();
