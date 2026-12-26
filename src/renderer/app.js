'use strict';
const api = window.launcher;
const $ = (id) => document.getElementById(id);
// L'interface est la meme partout : seuls quelques libelles nomment le systeme.
const WINDOWS = /Windows/.test(navigator.userAgent);
const MAC = /Macintosh/.test(navigator.userAgent);
const PC = MAC ? 'Mac' : 'PC';
const RECHERCHE = MAC ? '⌘ K' : 'Ctrl K';

let state = null;
let selected = null;
let statusTimer = null;

init();

async function init() {
  // La fenetre se deplace, se reduit et se ferme avant meme que l'etat soit lu.
  if (MAC) {
    document.querySelectorAll('.tb-search kbd, .palette-foot span:last-child').forEach((e) => { e.textContent = RECHERCHE; });
    $('btnSearch').title = `Recherche rapide (${RECHERCHE})`;
    $('groupePC').textContent = 'Jeu et Mac';
  }
  $('btnMin').onclick = () => api.minimize();
  $('btnMax').onclick = () => api.toggleMaximize();
  $('btnClose').onclick = () => api.close();
  renderMaxButton({ maximized: false, fullScreen: false });
  api.onWindowState(renderMaxButton);

  // D'abord ce que le launcher sait deja (aucun appel reseau) : l'interface
  // s'affiche tout de suite. L'etat complet suit, plus bas.
  state = await api.getState({ fast: true });

  renderRail();
  renderLinks();
  renderSession();

  // Le curseur s'arrete deux gigas sous la memoire du PC : Windows et le
  // launcher en ont besoin aussi, et un jeu qui fait swapper rame plus qu'il
  // n'en gagne.
  const ceiling = Math.max(4, Math.min(32, (state.totalRamGb || 16) - 2));
  $('ram').max = ceiling;
  $('ram').value = Math.min(state.ram.max, ceiling);
  $('ramValue').textContent = `${$('ram').value} Go`;
  $('ramHint').textContent = `Ton ${PC} : ${state.totalRamGb || '?'} Go · conseillé : 6 à 8 Go`;

  // Deux ecrans de connexion possibles : le hub (Discord) en production, le
  // couple fixe en developpement tant qu'aucun serveur n'est joignable.
  const viaHub = state.authMode === 'hub';
  $('hubLogin').hidden = !viaHub;
  $('formLogin').hidden = viaHub;

  if (state.authMode === 'offline') {
    const hint = $('loginHint');
    hint.hidden = false;
    hint.textContent = 'Mode développement : compte fictif, identifiants dans config/pack.json';
  }

  $('btnDiscord').onclick = () => connectHub({});
  $('btnUseCode').onclick = () => connectHub({ fallback: true });
  $('btnCancelPairing').onclick = async () => { await api.cancelPairing(); resetPairing(); };

  api.onPairing(({ mode, code, url }) => {
    if (!$('viewLogin').hidden) {
      $('pairingWait').hidden = false;
      $('btnDiscord').disabled = true;
      // Le bouton Discord s'efface : le clavier reprend sur ce qui reste a faire.
      $(mode === 'code' ? 'btnCancelPairing' : 'btnUseCode').focus();
      if (mode === 'code') {
        $('pairingCode').hidden = false;
        $('codeValue').textContent = code;
        $('codeUrl').textContent = `À saisir sur ${url}`;
        ajouterCopie($('pairingCode'), code);
        $('btnUseCode').hidden = true;
      }
      return;
    }
    noteCompte(mode === 'code'
      ? `Saisis le code ${code} sur ${url}`
      : 'Termine la connexion Discord dans ton navigateur.');
  });

  $('btnAddMicrosoft').hidden = !state.microsoftEnabled;

  $('btnUpdate').onclick = installUpdate;
  $('btnUpdateNotes').onclick = () => {
    const box = $('updateNotes');
    box.hidden = !box.hidden;
    $('btnUpdateNotes').setAttribute('aria-expanded', String(!box.hidden));
  };
  $('whatsNewClose').onclick = closeWhatsNew;
  $('whatsNewOk').onclick = closeWhatsNew;
  $('whatsNew').onclick = (e) => { if (e.target === $('whatsNew')) closeWhatsNew(); };
  $('discordPresence').checked = state.discordPresence !== false;
  $('discordPresence').onchange = async (e) => {
    try { e.target.checked = await api.setDiscordPresence(e.target.checked); } catch { e.target.checked = !e.target.checked; }
  };
  api.onUpdate(renderUpdate);
  api.getUpdate().then(renderUpdate);
  $('btnAccount').onclick = (e) => { e.stopPropagation(); toggleProfil(); };
  $('btnSettings').onclick = () => toggleSettings(!settingsOpen);
  $('btnCloseSettings').onclick = () => toggleSettings(false);
  for (const tab of document.querySelectorAll('.settings-nav button')) {
    tab.onclick = () => showTab(tab.dataset.tab);
  }
  $('btnLogout').onclick = async () => {
    await api.logout();
    toggleSettings(false);
    state = await api.getState();
    renderSession();
  };
  $('btnOpenGameDir').onclick = () => selected && api.openGameDir(selected.id);
  $('btnOpenDataDir').onclick = () => api.openDataDir();
  $('btnCheckUpdate').onclick = checkUpdate;
  $('btnDiagRun').onclick = runDiagnostic;
  $('btnDiagCopy').onclick = copyReport;
  $('btnOpenLogs').onclick = () => api.openLogs();
  $('btnGuideDetails').onclick = () => {
    $('crash').hidden = !$('crash').hidden;
    $('btnGuideDetails').textContent = $('crash').hidden ? 'Voir les détails techniques' : 'Masquer les détails';
  };
  $('btnSettingsSite').onclick = () => api.openExternal(state.hubSite);
  $('btnSettingsDiscord').onclick = () => api.openExternal(state.hubDiscord);
  $('btnAddMicrosoft').onclick = ajouterMicrosoft;
  $('btnCancelMicrosoft').onclick = () => api.cancelMicrosoft();
  $('formLogin').onsubmit = onLogin;
  $('railHome').onclick = () => select('home');
  $('tabServers').onclick = () => showDiscover();
  $('tabFriends').onclick = () => showFriends();
  $('tabAccount').onclick = () => showAccount();
  // Pastille de l'entree Amis. Une seule a la fois, par priorite : messages non lus
  // (compteur rouge), demandes d'ami et invitations (compteur ambre), groupe rejoint
  // (point). Le compteur des messages prend un liseré ambre si une demande attend aussi.
  addEventListener('hub-amis:non-lus', (e) => {
    const d = e.detail || {};
    const messages = Number(d.messages ?? d.total) || 0;
    const amis = Number(d.demandes) || 0;
    const groupes = Number(d.invitations) || 0;
    const nouveaux = Number(d.groupes) || 0;
    const demandes = amis + groupes;
    const tab = $('tabFriends');
    let b = tab.querySelector('.ping');
    if (!b) { b = document.createElement('b'); b.className = 'ping'; tab.append(b); }
    const compte = (n) => (n > 99 ? '99+' : String(n));
    b.dataset.genre = messages ? 'messages' : demandes ? 'demande' : 'groupe';
    b.textContent = messages ? compte(messages) : demandes ? compte(demandes) : '';
    b.classList.toggle('et-demande', Boolean(messages && demandes));
    b.hidden = !(messages || demandes || nouveaux);
    const pl = (n, un, plusieurs) => `${n} ${n > 1 ? plusieurs : un}`;
    const motifs = [
      messages && pl(messages, 'message non lu', 'messages non lus'),
      amis && pl(amis, 'demande d’ami', 'demandes d’ami'),
      groupes && pl(groupes, 'invitation de groupe', 'invitations de groupe'),
      nouveaux && pl(nouveaux, 'nouveau groupe', 'nouveaux groupes'),
    ].filter(Boolean);
    if (motifs.length) tab.title = motifs.join(' · ');
    else tab.removeAttribute('title');
  });
  // Rejoindre un ami : on passe par la page du serveur, qui montre l'avancement.
  addEventListener('hub-amis:rejoindre', async (e) => {
    const id = e.detail?.instance;
    if (!state.instances.some((i) => i.id === id)) return;
    e.preventDefault();
    await select(id);
    if (!bloquee(selected) && (!activity || activity.phase === 'done')) jouer();
  });
  $('tabNews').onclick = showFeed;
  $('readerClose').onclick = closeReader;
  $('reader').onclick = (e) => { if (e.target === $('reader')) closeReader(); };
  // Le bouton tourne pendant l'actualisation : on voit qu'il se passe quelque chose.
  $('btnHomeRefresh').onclick = async () => {
    const b = $('btnHomeRefresh');
    b.classList.add('spin');
    try { await recharger(); } finally { setTimeout(() => b.classList.remove('spin'), 300); }
  };
  setupCarousel();
  $('btnHubSite').onclick = () => api.openExternal(state.hubSite);
  $('btnHubDiscord').onclick = () => api.openExternal(state.hubDiscord);
  $('btnPlay').onclick = jouer;
  $('progressPause').onclick = basculerPause;
  $('progressCancel').onclick = (e) => annulerInstall(e.currentTarget);
  setupInstanceMenu();
  setupStructure();

  $('ram').oninput = async (e) => {
    $('ramValue').textContent = `${e.target.value} Go`;
    await api.setRam({ max: Number(e.target.value) });
  };

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && state?.loggedIn) { e.preventDefault(); togglePalette(); return; }
    if (e.key === 'Escape' && !$('palette').hidden) { closePalette(); return; }
    if (e.key === 'Escape' && $('cloche')) { fermerCloche(); return; }
    if (e.key === 'Escape' && $('profil')) { fermerProfil(); return; }
    if (e.key === 'Escape' && !$('tour').hidden) { endTour(); return; }
    if (e.key === 'Escape' && !$('onb').hidden) { finirAccueil(); return; }
    if (e.key === 'Escape' && document.querySelector('.edition-layer')) { document.querySelector('.edition-layer').remove(); return; }
    if (e.key === 'Escape' && $('drawer').classList.contains('on')) { closeDrawer(); return; }
    if (e.key === 'Escape' && !$('whatsNew').hidden) { closeWhatsNew(); return; }
    if (e.key === 'Escape' && !$('logs').hidden) { closeLogs(); return; }
    if (e.key === 'Escape' && !$('reader').hidden) { closeReader(); return; }
    if (e.key === 'Escape' && !$('mods').hidden && !$('mods').classList.contains('inline')) { closeMods(); return; }
    if (e.key === 'Escape' && settingsOpen) toggleSettings(false);
    if (e.key === 'F11') { e.preventDefault(); api.toggleFullScreen(); }
  });

  api.onProgress(onProgress);
  api.onGameEvent(onGameEvent);
  // Interface rechargee pendant une installation ou une partie : on reprend ou l'on en etait.
  api.gameActivity?.().then((a) => {
    if (!a || activity) return;
    activity = a.phase === 'install' ? { id: a.id, phase: 'install', progress: { index: 0, percent: null, label: 'Préparation' } } : a;
    renderActivity();
  }).catch(() => {});
  api.onAuthCode(({ code, url }) => {
    const adresse = url.replace(/^https?:\/\//, '');
    $('msPairing').hidden = false;
    $('msCodeValue').textContent = code;
    $('msCodeUrl').textContent = `À saisir sur ${adresse}`;
    ajouterCopie($('msPairing').querySelector('.code-box'), code);
    noteCompte('Page Microsoft ouverte dans ton navigateur.');
    ms = { ...ms, code, url: adresse };
    majMicrosoft();
  });

  // L'accueil du HUB ouvre toujours le launcher : de la, un clic mene au serveur.
  select('home');
  if (state.loggedIn) {
    refreshCounts();
    loadFeed();
  }
  if (state.instancesSource === 'pending') api.getState().then(actualiser).catch(() => {});
  else { maybeLauncherNotes(); annoncerMajs(); }
  // Veille : une publication du modpack s'annonce sans redemarrer le launcher.
  setInterval(veille, VEILLE_MS);
}

const VEILLE_MS = 3 * 60 * 1000;

/** Relit l'etat aupres du HUB, sauf pendant une installation ou une partie (rien a annoncer alors). */
async function veille() {
  if (activity || !state?.loggedIn) return;
  try { actualiser(await api.getState()); } catch { /* HUB injoignable : on reessaiera */ }
}

/**
 * L'etat complet arrive apres le premier affichage : on met a jour sur place,
 * sans rejouer les animations ni deplacer le joueur qui a deja clique.
 */
function actualiser(next) {
  state = next;
  maybeLauncherNotes();
  annoncerMajs();
  renderSession();
  if (!state.loggedIn) return;
  renderRail();
  refreshCounts();
  loadFeed();
  if (selected) {
    const meme = state.instances.find((i) => i.id === selected.id);
    if (!meme) { select('home'); return; }
    selected = meme;
    renderPackNews();
    renderActivity();
    renderAccountChip();
    refreshStatus();
    askSize();
  } else if (!$('home').hidden) {
    renderHome();
    renderAccountChip();
  }
}

/** Dernier serveur ouvert : l'onglet Serveurs y ramene. */
let lastServer = null;

/* ------------------------------------------------------------ rail gauche */

/**
 * Liste des serveurs : vignette, nom, et sous le nom ce qui decide d'un clic,
 * le nombre de joueurs connectes avant tout.
 */
function renderRail() { gardantFocus(document.querySelector('.rail-lists'), dessinerRail); }

function dessinerRail() {
  const list = $('instanceList');
  const favList = $('favList');
  list.replaceChildren();
  favList.replaceChildren();
  const favs = favorites();
  const recents = (a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0) || a.name.localeCompare(b.name, 'fr');
  const lib = orderedInstances();
  const enTete = lib.filter((i) => favs.includes(i.id)).sort(recents);
  const autres = lib.filter((i) => !favs.includes(i.id)).sort(recents);
  const ouvert = readPref(FAV_OPEN_KEY, true);
  $('favToggle').hidden = !enTete.length;
  $('favToggle').setAttribute('aria-expanded', String(ouvert));
  $('favCount').textContent = enTete.length || '';
  favList.hidden = !enTete.length || !ouvert;
  $('recentTitle').hidden = !autres.length;
  $('railEmpty').hidden = lib.length > 0 || state.instancesSource === 'pending';

  for (const instance of [...enTete, ...autres]) {
    const cible = favs.includes(instance.id) ? favList : list;
    const li = document.createElement('li');
    const row = document.createElement('button');
    row.className = 'tile';
    row.dataset.id = instance.id;
    row.style.setProperty('--tint', instance.accent || '#2a2f3d');
    row.onclick = () => select(instance.id);

    const mark = document.createElement('span');
    mark.className = 'tile-mark';
    if (instance.logo) {
      // Logo sans fond : plus de carre de couleur derriere, il se pose tel quel.
      mark.classList.add('avec-logo');
      const img = document.createElement('img');
      img.src = instance.logo;
      img.alt = '';
      mark.append(img);
    } else {
      // A defaut de vignette, les initiales : lisibles et jamais manquantes.
      mark.textContent = initials(instance.name);
      mark.style.color = lisibleSur(instance.accent || '#2a2f3d');
    }

    const text = document.createElement('span');
    text.className = 'tile-text';
    const name = document.createElement('span');
    name.className = 'tile-name';
    const label = document.createElement('span');
    label.textContent = instance.name;
    name.append(label);
    // Etat saisi dans le panneau (maintenance, bientot...) : en pastille, a cote du nom.
    if (instance.status?.label) {
      const badge = document.createElement('span');
      badge.className = 'tile-badge';
      badge.textContent = instance.status.label;
      name.append(badge);
    }
    const live = document.createElement('span');
    live.className = 'tile-live';
    text.append(name, live);

    row.append(mark, text);
    li.append(row);
    cible.append(li);
    renderLive(instance);
  }
  refreshRailSelection();
}

/**
 * Joueurs connectes par serveur, demandes au serveur de jeu lui-meme comme le
 * fait la liste multijoueur. `undefined` : pas encore de reponse ; `null` :
 * serveur injoignable.
 */
const counts = new Map();
let countsTimer = null;

/**
 * Sans adresse de serveur, le compteur vient du HUB : les joueurs en jeu via le
 * launcher. Recu avec la liste, puis relu a chaque tour.
 */
const playing = new Map();

async function refreshCounts() {
  clearTimeout(countsTimer);
  for (const i of state.instances) if (typeof i.playing === 'number' && !playing.has(i.id)) playing.set(i.id, i.playing);

  const pinged = state.instances.filter((i) => i.server?.host);
  const fromHub = state.instances.filter((i) => !i.server?.host);
  await Promise.all([
    ...pinged.map(async (instance) => {
      const status = await api.instanceStatus(instance.id).catch(() => null);
      counts.set(instance.id, status);
      renderLive(instance);
    }),
    fromHub.length && api.instancesPlaying().then((table) => {
      for (const instance of fromHub) {
        if (typeof table?.[instance.id] === 'number') playing.set(instance.id, table[instance.id]);
        renderLive(instance);
      }
    }).catch(() => {}),
  ]);
  // Les cartes de l'accueil affichent aussi les joueurs en ligne.
  if (!selected && !$('home').hidden && !settingsOpen) renderHome();
  countsTimer = setTimeout(refreshCounts, 60000);
}

/**
 * Redessine un bloc sans faire perdre sa place au clavier : l'element actif est
 * retrouve par ce qui l'identifie (id, serveur, action), pas par sa position.
 */
function gardantFocus(boite, dessiner) {
  const actif = document.activeElement;
  if (!boite || !actif || actif === document.body || !boite.contains(actif)) { dessiner(); return; }
  const porteur = actif.closest('[data-id]');
  const cle = ['a', 'qa', 'f', 'v', 's', 'p'].find((k) => actif.dataset[k] !== undefined);
  const selecteur = actif.id ? `#${CSS.escape(actif.id)}`
    : `${porteur && porteur !== actif ? `[data-id="${CSS.escape(porteur.dataset.id)}"] ` : ''}${cle ? `[data-${cle}="${CSS.escape(actif.dataset[cle])}"]`
      : porteur === actif ? `[data-id="${CSS.escape(actif.dataset.id)}"]` : actif.classList.contains('carte-lien') ? '.carte-lien' : actif.tagName.toLowerCase()}`;
  dessiner();
  if (!boite.contains(document.activeElement)) boite.querySelector(selecteur)?.focus({ preventScroll: true });
}

const connectes = (n) => `${n.toLocaleString('fr-FR')} en ligne`;

/**
 * Ligne sous le nom : toujours le nombre de joueurs. L'etat saisi dans le
 * panneau (bientot, maintenance) reste en pastille a cote du nom.
 */
function renderLive(instance) {
  const row = document.querySelector(`.tile[data-id="${CSS.escape(instance.id)}"]`);
  const live = row?.querySelector('.tile-live');
  if (!live) return;

  let tone = '';
  let text;
  const ici = activity?.id === instance.id ? activity.phase : null;
  if (ici === 'playing' || ici === 'starting' || ici === 'install') {
    tone = 'act';
    text = ici === 'playing' ? 'En jeu' : ici === 'starting' ? 'Démarrage…' : activity.repair ? 'Réparation…' : activity.only ? 'Installation…' : 'Préparation…';
  } else if (instance.server?.host) {
    // Le serveur de jeu repond lui-meme : le chiffre de la liste multijoueur.
    if (!counts.has(instance.id)) {
      text = 'Connexion…';
    } else if (counts.get(instance.id) === null) {
      tone = 'off';
      text = 'Hors ligne';
    } else {
      tone = 'on';
      text = connectes(counts.get(instance.id).online);
    }
  } else if (playing.has(instance.id)) {
    const n = playing.get(instance.id);
    tone = n > 0 ? 'on' : 'idle';
    text = connectes(n);
  } else {
    text = 'Connexion…';
  }

  live.className = `tile-live${tone ? ` ${tone}` : ''}`;
  live.replaceChildren();
  if (tone) {
    const dot = document.createElement('span');
    dot.className = 'tile-dot';
    live.append(dot);
  }
  live.append(text);
  row.setAttribute('aria-label', `${instance.name}, ${text}`);
}

const ENCRE = '#10131a';

/**
 * Couleur de texte a poser sur l'accent.
 *
 * On ne tranche pas sur un seuil arbitraire : on calcule le rapport de
 * contraste (WCAG) avec le blanc et avec l'encre, et on garde le meilleur des
 * deux. Un gris acier et un dore reclament de l'encre, un bleu franc du blanc.
 */
function lisibleSur(hex) {
  const l = luminance(hex);
  const contraste = (autre) => {
    const [a, b] = [l, luminance(autre)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  };
  return contraste('#ffffff') >= contraste(ENCRE) ? '#ffffff' : ENCRE;
}

function luminance(hex) {
  const v = hex.replace('#', '');
  const p = v.length === 3 ? v.split('').map((c) => c + c) : v.match(/../g) || [];
  const [r, g, b] = p.map((c) => {
    const n = parseInt(c, 16) / 255;
    return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  // Ponderation de l'oeil : le vert compte plus que le rouge et le bleu.
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const initials = (name) => name.split(/[\s-]+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase();

async function select(id) {
  // Une instance disparue (acces retire, instance supprimee) renvoie a
  // l'accueil plutot que sur une autre instance choisie au hasard.
  selected = id === 'home' ? null : state.instances.find((i) => i.id === id) || null;
  closeSettingsView();
  closeDiscover();
  closeFeed();
  hideGuide();
  closeInstanceMenu();
  if (!selected) return showHome();

  lastServer = selected.id;
  renderTabs('server');
  showServerTab('apercu');
  $('home').hidden = true;
  $('hero').hidden = false;
  $('news').hidden = false;
  $('railHome').setAttribute('aria-current', 'false');

  await api.selectInstance(selected.id);

  for (const el of document.querySelectorAll('.tile')) {
    el.setAttribute('aria-current', String(el.dataset.id === selected.id));
  }

  const accent = selected.accent || '#4c8dff';
  document.documentElement.style.setProperty('--accent', accent);
  // Le texte du bouton suit la clarte de l'accent : blanc sur une couleur
  // sombre, encre sur une couleur claire. Sans cela, un accent pale comme un
  // gris acier ou un dore donne un bouton illisible.
  document.documentElement.style.setProperty('--on-accent', lisibleSur(accent));

  // Image de fond si elle existe, degrade de l'instance sinon : l'interface
  // reste presentable avant qu'aucun visuel n'ait ete produit.
  const [from, to] = selected.gradient || ['#1b2a4a', '#0d1420'];
  setScene(selected.background ? `url("${selected.background}")` : `linear-gradient(160deg, ${from}, ${to})`);

  // Le titre central a sa propre image quand elle existe : la vignette du rail
  // est carree et lisible en petit, un titre est large. Les confondre donne soit
  // une vignette etiree, soit un titre minuscule.
  const title = $('instanceLogo');
  title.replaceChildren();
  if (selected.titleImage) {
    const img = document.createElement('img');
    img.src = selected.titleImage;
    img.alt = selected.name;
    title.append(img);
  } else {
    title.textContent = selected.name;
  }

  $('instanceMeta').textContent = `${selected.name} · Minecraft ${selected.minecraft} · Fabric ${selected.loader}`;
  $('crash').hidden = true;

  // Presentation du serveur : accroche, description et version, telles que
  // l'equipe les a saisies dans le panneau du HUB.
  $('heroKicker').hidden = !selected.tagline;
  $('heroKicker').textContent = selected.tagline || '';
  $('heroDesc').hidden = !selected.description;
  $('heroDesc').textContent = selected.description || '';
  $('heroVersion').textContent = `Minecraft ${selected.minecraft} · Fabric ${selected.loader}`;
  document.body.classList.add('vue-serveur');
  animateIn($('hero'));

  habiller($('hero'), selected, '--banner');
  renderHeroExtras();
  renderServerNews();
  renderServerNotes();
  renderPackNews();
  renderActivity();
  renderAccountChip();
  refreshStatus();
  askSize();
}

/** Vrai quand l'instance ne peut pas etre lancee faute du bon compte. */
const bloquee = (instance) => !instance.player;

/**
 * Poids d'une premiere installation, par serveur : affiche sur le bouton
 * « Installer ». Demande une fois, a l'ouverture de la page d'un serveur
 * jamais installe.
 */
const sizes = new Map();

function askSize() {
  const id = selected?.id;
  if (!id || selected.installed || bloquee(selected) || sizes.has(id) || !api.instanceSize) return;
  sizes.set(id, null);
  api.instanceSize(id).then((bytes) => {
    if (!bytes) { sizes.delete(id); return; }
    sizes.set(id, bytes);
    if (selected?.id === id) renderActivity();
  }).catch(() => sizes.delete(id));
}

/** Le bouton principal : installer d'abord, jouer ensuite. */
let arretArme = false;
const jouer = () => {
  if (activity?.phase === 'playing' && activity.id === selected?.id) {
    if (!arretArme) {
      arretArme = true;
      renderActivity();
      setTimeout(() => { if (arretArme) { arretArme = false; renderActivity(); } }, 4000);
      return;
    }
    arretArme = false;
    api.stopGame();
    return;
  }
  return selected.installed ? play({}) : choisirEdition(selected);
};

/** « 3 h 20 de jeu », ou rien en dessous d'une minute. */
function tempsDeJeu(ms) {
  const min = Math.floor((ms || 0) / 60000);
  if (min < 1) return '';
  if (min < 60) return `${min} min de jeu`;
  const h = Math.floor(min / 60);
  return `${nf(h)} h${min % 60 ? ` ${String(min % 60).padStart(2, '0')}` : ''} de jeu`;
}

function renderPlaytime() {
  const texte = selected ? tempsDeJeu(selected.playtime) : '';
  $('heroPlaytime').hidden = !texte;
  $('heroPlaytime').textContent = texte;
}

function renderPlayer() {
  const player = selected.player;

  document.querySelector('.hero').classList.toggle('locked', bloquee(selected));

  // Le compte qui joue est dans la capsule du haut ; sans compte, le bouton
  // lui-meme dit quoi faire.
  const play = $('btnPlay');
  const install = Boolean(player) && !selected.installed;
  play.classList.toggle('install', install);
  play.replaceChildren(!player ? 'Ajouter un compte Minecraft' : install ? 'Installer' : aMaj(selected) ? 'Mettre à jour' : 'Jouer');
  if (install && sizes.get(selected.id)) {
    const poids = document.createElement('span');
    poids.className = 'play-size';
    poids.textContent = `· ${taille(sizes.get(selected.id))}`;
    play.append(poids);
  }
  renderPlaytime();
  // Le bouton reste actif meme bloque : il mene la ou l'on debloque.
  $('btnPlay').disabled = !player && selected.mode === 'microsoft' && !state.microsoftEnabled;
}

/* ------------------------------------------------------------ etat serveur */

async function refreshStatus() {
  clearTimeout(statusTimer);
  const id = selected.id;
  const box = $('statusChip');
  const show = (tone, label) => {
    box.hidden = false;
    $('statusDot').className = `dot ${tone}`;
    $('statusText').textContent = label;
  };

  // Rien a dire tant que le joueur ne peut pas jouer (le bouton le dit) ou
  // qu'aucun serveur n'est relie : l'etat n'apparait que s'il informe.
  box.hidden = true;
  if (bloquee(selected)) return;

  // Un statut saisi dans le panneau l'emporte : une maintenance annoncee doit
  // s'afficher meme si le serveur repond encore.
  if (selected.status) {
    const s = selected.status;
    show(s.tone === 'warn' ? 'warn' : 'off', s.detail ? `${s.label} \u00b7 ${s.detail}` : s.label);
    return;
  }
  if (!selected.server?.host) {
    // Pas d'adresse a interroger : le compte du HUB, comme dans la liste.
    if (playing.has(id)) {
      const n = playing.get(id);
      show(n > 0 ? 'on' : '', `${n} ${n > 1 ? 'joueurs' : 'joueur'} en ligne`);
    }
    statusTimer = setTimeout(refreshStatus, 60000);
    return;
  }

  show('', 'Vérification…');
  const status = await api.instanceStatus(id);
  if (id !== selected?.id) return; // l'utilisateur a change d'instance entre-temps

  if (!status) show('off', 'Serveur hors ligne');
  else show('on', `${status.online} ${status.online > 1 ? 'joueurs' : 'joueur'} en ligne`);

  statusTimer = setTimeout(refreshStatus, 60000);
}

/* ----------------------------------------------------- menu du serveur */

function setupInstanceMenu() {
  const menu = $('instanceMenu');
  $('btnInstance').onclick = (e) => {
    e.stopPropagation();
    if (menu.hidden) openInstanceMenu();
    else closeInstanceMenu();
  };
  menu.onclick = (e) => e.stopPropagation();
  document.addEventListener('click', () => closeInstanceMenu());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeInstanceMenu(); });

  // Reparer relit tout le serveur : on demande confirmation, dans le menu.
  $('menuRepair').onclick = () => { $('repairConfirm').hidden = false; $('menuRepair').hidden = true; };
  $('repairCancel').onclick = () => { $('repairConfirm').hidden = true; $('menuRepair').hidden = false; };
  $('repairGo').onclick = () => { closeInstanceMenu(); play({ repair: true }); };
  $('menuFolder').onclick = () => { closeInstanceMenu(); api.openGameDir(selected.id); };
  $('menuShots').onclick = () => { closeInstanceMenu(); api.openGameDir(selected.id, 'screenshots'); };
  $('menuRam').onclick = () => { closeInstanceMenu(); pointTo('jeu', $('ram')); };
  $('menuImport').onclick = openImport;
  $('menuLogs').onclick = () => { closeInstanceMenu(); openLogs('jeu'); };
  $('menuMods').onclick = () => { closeInstanceMenu(); openMods(); };
  setupMods();
  $('btnGuideLogs').onclick = () => openLogs(guideLog);
  $('btnGuideShare').onclick = async () => { await openLogs(guideLog); askShare(); };
  $('btnGuideRepair').onclick = () => { hideGuide(); play({ repair: true }); };
  $('btnGuideClose').onclick = () => hideGuide();
  $('btnBell').onclick = (e) => { e.stopPropagation(); toggleCloche(); };
  document.addEventListener('click', (e) => { if (!e.target.closest('#cloche')) fermerCloche(); });
  renderClocheDot();
  setupLogs();
  $('importClose').onclick = () => { $('importBox').hidden = true; $('menuImport').hidden = false; $('instanceMenu').classList.remove('importing'); };
  // Deux temps, comme la reparation : un clic malheureux ne coupe pas une partie.
  $('menuStop').onclick = () => { $('stopConfirm').hidden = false; $('menuStop').hidden = true; };
  $('stopCancel').onclick = () => { $('stopConfirm').hidden = true; $('menuStop').hidden = false; };
  $('stopGo').onclick = () => { closeInstanceMenu(); api.stopGame(); };
}

function openInstanceMenu() {
  if (!selected) return;
  $('instanceMenuTitle').textContent = selected.name;
  $('menuRamValue').textContent = `${$('ram').value} Go`;
  $('menuBuild').textContent = selected.build
    ? `Modpack en version ${selected.build} \u00b7 Minecraft ${selected.minecraft}`
    : `Aucun modpack publié \u00b7 Minecraft ${selected.minecraft}`;
  $('repairConfirm').hidden = true;
  $('menuRepair').hidden = false;
  $('stopConfirm').hidden = true;
  $('menuStop').hidden = !(activity?.phase === 'playing' && activity.id === selected.id);
  $('importBox').hidden = true;
  $('menuImport').hidden = false;
  $('instanceMenu').classList.remove('importing');
  $('instanceMenu').hidden = false;
  $('btnInstance').setAttribute('aria-expanded', 'true');
  $('instanceMenu').querySelector('[role="menuitem"]:not([hidden]):not(:disabled)')?.focus({ preventScroll: true });
}

/**
 * Reprise des touches et des options d'une autre installation de Minecraft :
 * le launcher liste celles qu'il trouve sur ce PC, le joueur choisit.
 */
async function openImport() {
  const id = selected.id;
  const note = $('importNote');
  const list = $('importList');
  $('menuImport').hidden = true;
  $('importBox').hidden = false;
  $('instanceMenu').classList.add('importing');
  list.replaceChildren();
  note.textContent = 'Recherche des installations de Minecraft…';

  let sources = [];
  try { sources = (await api.optionSources(id)) || []; } catch { /* liste vide : le message le dit */ }
  if (selected?.id !== id || $('importBox').hidden) return;
  if (!sources.length) {
    note.textContent = `Aucune autre installation de Minecraft trouvée sur ce ${PC}.`;
    return;
  }
  note.textContent = 'Reprendre touches, souris, champ de vision, volumes et langue depuis :';
  for (const s of sources) {
    const b = document.createElement('button');
    b.className = 'import-src';
    const nom = document.createElement('span');
    nom.textContent = s.label;
    const date = document.createElement('small');
    date.textContent = quand(s.mtime);
    b.append(nom, date);
    b.onclick = async () => {
      for (const autre of list.children) autre.disabled = true;
      try {
        const r = await api.importOptions(id, s.key);
        list.replaceChildren();
        note.textContent = r.count
          ? `${r.count} réglage${r.count > 1 ? 's' : ''} repris de ${r.label}, appliqués au prochain lancement.`
          : 'Rien à reprendre dans cette installation.';
      } catch (ex) {
        note.textContent = clean(ex.message);
        for (const autre of list.children) autre.disabled = false;
      }
    };
    list.append(b);
  }
}

function closeInstanceMenu() {
  if (!$('instanceMenu').hidden && $('instanceMenu').contains(document.activeElement)) $('btnInstance').focus();
  $('instanceMenu').hidden = true;
  $('btnInstance').setAttribute('aria-expanded', 'false');
}

/* ------------------------------------------------------------- actualites */

/**
 * Le fil vient du HUB : actualites du HUB (`instance` nul) et des serveurs que
 * le joueur voit. Lu au demarrage, puis toutes les dix minutes.
 */
let feed = { items: [], source: 'none' };
let feedKind = 'all';
let feedSource = 'all';
let feedTimer = null;

const KINDS = [
  { key: 'all', label: 'Tout' },
  { key: 'ouverture', label: 'Ouvertures', one: 'Ouverture' },
  { key: 'mise-a-jour', label: 'Mises à jour', one: 'Mise à jour' },
  { key: 'evenement', label: 'Événements', one: 'Événement' },
  { key: 'annonce', label: 'Annonces', one: 'Annonce' },
];
const kindLabel = (k) => KINDS.find((x) => x.key === k)?.one || 'Annonce';

/** Actualites deja vues sur ce PC : le point de l'onglet et les pastilles « Nouveau ». */
const SEEN_KEY = 'hub.actusVues';
const NEW_DAYS = 45;
const seenNews = () => new Set(readPref(SEEN_KEY, []));
const isNew = (item, seen = seenNews()) =>
  !seen.has(item.id) && Date.now() - Date.parse(item.date) < NEW_DAYS * 86400000;

function markNewsSeen(items) {
  const seen = readPref(SEEN_KEY, []);
  const add = items.map((i) => i.id).filter((id) => !seen.includes(id));
  if (add.length) writePref(SEEN_KEY, [...add, ...seen].slice(0, 400));
  renderNewsDot();
}

function renderNewsDot() {
  const seen = seenNews();
  $('newsDot').hidden = !feed.items.some((i) => isNew(i, seen));
}

async function loadFeed() {
  clearTimeout(feedTimer);
  try {
    feed = await api.listNews();
  } catch {
    // Le fil precedent reste affiche : une erreur passagere n'efface rien.
  }
  renderNewsDot();
  annoncerActus();
  if (!$('feed').hidden) renderFeed();
  else if (selected) renderServerNews();
  else if (!$('home').hidden) renderNow();
  feedTimer = setTimeout(loadFeed, 10 * 60000);
}

/** Serveur d'une actualite, ou null pour le HUB. */
const sourceOf = (item) => (item.instance ? state.instances.find((i) => i.id === item.instance) || null : null);

/** Date lisible d'un coup d'oeil : recente en jours, ancienne en date. */
function quand(iso) {
  const d = new Date(iso);
  const jours = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (jours < 1 && new Date().getDate() === d.getDate()) return 'aujourd’hui';
  if (jours < 2) return 'hier';
  if (jours < 7) return `il y a ${jours} j`;
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

/** Fond d'une carte : son image, sinon les couleurs du serveur (ou du HUB). */
function cardBackground(item) {
  if (item.image) return `url(${JSON.stringify(item.image)})`;
  const src = sourceOf(item);
  const [from, to] = src?.gradient || ['#1d3b3a', '#0c1716'];
  return `linear-gradient(150deg, ${src?.accent || HUB_ACCENT} -40%, ${from} 35%, ${to})`;
}

/** Petite ligne « logo nom · type · date » au-dessus d'un titre. */
function newsMeta(item, { date = true } = {}) {
  const meta = document.createElement('span');
  meta.className = 'news-meta';
  const src = sourceOf(item);
  const logo = src?.logo || (item.instance ? null : 'img/hubrp-epure.svg');
  if (logo) {
    const img = document.createElement('img');
    img.src = logo;
    img.alt = '';
    meta.append(img);
  }
  const name = document.createElement('strong');
  name.textContent = src?.name || 'HUB';
  meta.append(name, ` · ${kindLabel(item.kind)}`);
  if (date) meta.append(` · ${quand(item.date)}`);
  return meta;
}

function newsCard(item, className, seen) {
  const card = document.createElement('button');
  card.className = className;
  card.style.setProperty('--card', cardBackground(item));
  card.onclick = () => openReader(item);
  if (isNew(item, seen)) {
    const badge = document.createElement('span');
    badge.className = 'news-new';
    badge.textContent = 'Nouveau';
    card.append(badge);
  }
  return card;
}

/* --- onglet Actualites --- */

function showFeed() {
  selected = null;
  clearTimeout(statusTimer);
  closeSettingsView();
  closeInstanceMenu();
  hideGuide();
  document.body.classList.remove('vue-serveur');
  closeDiscover();
  document.body.classList.add('vue-actus');
  $('home').hidden = true;
  $('hero').hidden = true;
  $('news').hidden = true;
  $('crash').hidden = true;
  $('feed').hidden = false;
  refreshRailSelection();
  renderTabs('news');
  document.documentElement.style.setProperty('--accent', HUB_ACCENT);
  document.documentElement.style.setProperty('--on-accent', lisibleSur(HUB_ACCENT));
  setScene('url("img/hub-fond.webp")');
  renderFeed();
  animateIn($('feed'));
  // Vu en ouvrant l'onglet : le point disparait, les pastilles restent jusqu'a la prochaine visite.
  markNewsSeen(feed.items);
  loadFeed();
}

function closeFeed() {
  $('feed').hidden = true;
  document.body.classList.remove('vue-actus');
  renderTabs('servers');
}

function renderTabs(view) {
  $('tabNews').setAttribute('aria-current', String(view === 'news'));
  $('tabServers').setAttribute('aria-current', String(view === 'servers'));
  document.body.dataset.page = view;
  $('railHome').setAttribute('aria-current', String(view === 'home'));
  $('tabFriends').setAttribute('aria-current', String(view === 'friends'));
  $('tabAccount')?.setAttribute('aria-current', String(view === 'account'));
  $('btnSettings').setAttribute('aria-current', String(view === 'settings'));
}

/** Page affichee sous les parametres : c'est elle qu'on retrouve en les fermant. */
const pageCourante = () => (document.body.classList.contains('vue-compte') ? 'account' : document.body.classList.contains('vue-amis') ? 'friends' : document.body.classList.contains('vue-actus') ? 'news'
  : document.body.classList.contains('vue-decouverte') ? 'servers' : selected ? 'server' : 'home');

function renderFeed() {
  const seen = seenNews();
  const items = feed.items;

  // Filtres : tous les types, et seulement les sources qui ont publie quelque chose.
  const kinds = $('feedKinds');
  kinds.replaceChildren();
  for (const k of KINDS) {
    const b = document.createElement('button');
    b.className = 'feed-kind';
    b.textContent = k.label;
    b.setAttribute('aria-pressed', String(feedKind === k.key));
    b.onclick = () => { feedKind = k.key; renderFeed(); };
    kinds.append(b);
  }

  const sources = [{ key: 'all', name: 'Tout' }];
  if (items.some((i) => !i.instance)) sources.push({ key: 'hub', name: 'HUB', logo: 'img/hubrp-epure.svg' });
  for (const inst of orderedInstances()) {
    if (items.some((i) => i.instance === inst.id)) sources.push({ key: inst.id, name: inst.name, logo: inst.logo });
  }
  if (!sources.some((s) => s.key === feedSource)) feedSource = 'all';
  const row = $('feedSources');
  row.replaceChildren();
  row.hidden = sources.length <= 2;
  for (const s of sources) {
    const b = document.createElement('button');
    b.className = 'feed-source';
    b.setAttribute('aria-pressed', String(feedSource === s.key));
    if (s.logo) {
      const img = document.createElement('img');
      img.src = s.logo;
      img.alt = '';
      b.append(img);
    }
    b.append(s.name);
    b.onclick = () => { feedSource = s.key; renderFeed(); };
    row.append(b);
  }

  const list = items.filter((i) =>
    (feedKind === 'all' || i.kind === feedKind)
    && (feedSource === 'all' || (feedSource === 'hub' ? !i.instance : i.instance === feedSource)));

  $('feedNote').hidden = feed.source !== 'cache';
  $('feedNote').textContent = 'HUB injoignable, dernières actualités reçues';

  const top = $('feedTop');
  const grid = $('feedGrid');
  top.replaceChildren();
  grid.replaceChildren();
  top.hidden = list.length === 0;

  const empty = $('feedEmpty');
  empty.hidden = list.length > 0;
  if (!list.length) {
    const filtre = feedKind !== 'all' || feedSource !== 'all';
    $('feedEmptyTitle').textContent = filtre ? 'Rien dans cette sélection' : 'Aucune actualité pour l’instant';
    $('feedEmptyText').textContent = filtre
      ? 'Essaie un autre type ou un autre serveur.'
      : '';
    return;
  }

  // A la une : la plus recente (ou l'epinglee), en grand ; les trois suivantes a cote.
  const [first, ...rest] = list;
  const lead = newsCard(first, 'news-lead', seen);
  const lt = document.createElement('span');
  lt.className = 'news-lead-text';
  const title = document.createElement('span');
  title.className = 'news-lead-title';
  title.textContent = first.title;
  lt.append(newsMeta(first), title);
  if (first.body) {
    const ex = document.createElement('span');
    ex.className = 'news-lead-excerpt';
    ex.textContent = first.body.replace(/\s+/g, ' ').slice(0, 220);
    lt.append(ex);
  }
  const read = document.createElement('span');
  read.className = 'news-read';
  read.textContent = 'Lire →';
  lt.append(read);
  lead.append(lt);

  const side = document.createElement('div');
  side.className = 'news-side';
  for (const item of rest.slice(0, 3)) {
    const c = newsCard(item, 'news-mini', seen);
    const t = document.createElement('span');
    t.className = 'news-mini-title';
    t.textContent = item.title;
    c.append(newsMeta(item, { date: false }), t);
    side.append(c);
  }
  top.append(lead);
  if (side.childElementCount) top.append(side);
  top.classList.toggle('solo', !side.childElementCount);

  for (const item of rest.slice(3)) {
    const c = newsCard(item, 'news-card', seen);
    const pic = document.createElement('span');
    pic.className = 'news-card-pic';
    const body = document.createElement('span');
    body.className = 'news-card-body';
    const t = document.createElement('span');
    t.className = 'news-card-title';
    t.textContent = item.title;
    body.append(newsMeta(item), t);
    c.append(pic, body);
    grid.append(c);
  }
}

/* --- actualites en bas de la page d'un serveur --- */

function renderServerNews() {
  const box = $('news');
  box.replaceChildren();
  if (!selected) return;
  const seen = seenNews();
  const items = feed.items.filter((i) => i.instance === selected.id);
  // Sans actualite, pas de cartes vides : la scene garde son decor.
  box.hidden = items.length === 0;
  // Autant de colonnes que de cartes, plus la tuile « Toutes les actus » : pas de trou.
  const shown = Math.min(items.length, 3);
  box.style.gridTemplateColumns = `repeat(${shown}, minmax(0, 1fr)) 128px`;
  box.style.maxWidth = `${shown * 250 + 140}px`;
  for (const item of items.slice(0, 3)) {
    const c = newsCard(item, 'card', seen);
    const t = document.createElement('h3');
    t.className = 'card-title';
    t.textContent = item.title;
    const meta = document.createElement('span');
    meta.className = 'card-meta';
    meta.textContent = `${kindLabel(item.kind)} · ${quand(item.date)}`;
    c.append(meta, t);
    box.append(c);
  }
  if (items.length) {
    const all = document.createElement('button');
    all.className = 'card all';
    const n = items.filter((i) => isNew(i, seen)).length;
    all.innerHTML = '<span class="card-arrow">→</span>';
    const t = document.createElement('span');
    t.className = 'card-title';
    t.textContent = 'Toutes les actus';
    if (n) {
      const k = document.createElement('span');
      k.className = 'card-count';
      k.textContent = `${n} nouvelle${n > 1 ? 's' : ''}`;
      all.prepend(k);
    }
    all.append(t);
    all.onclick = () => { feedSource = selected.id; feedKind = 'all'; showFeed(); };
    box.append(all);
  }
}

/* --- lecture --- */

let readerReturn = null;

function openReader(item) {
  readerReturn = document.activeElement;
  const src = sourceOf(item);
  $('readerImage').style.setProperty('--card', cardBackground(item));
  $('readerImage').classList.toggle('plain', !item.image);
  $('readerMeta').replaceChildren(newsMeta(item));
  $('readerTitle').textContent = item.title;
  // Texte brut, sauts de ligne gardes par le CSS : rien d'interprete.
  $('readerText').textContent = item.body || '';
  $('readerText').hidden = !item.body;
  $('readerLink').hidden = !item.url;
  $('readerLink').onclick = () => api.openExternal(item.url);
  document.documentElement.style.setProperty('--reader-accent', src?.accent || HUB_ACCENT);
  $('reader').hidden = false;
  $('readerClose').focus();
  markNewsSeen([item]);
}

function closeReader() {
  if ($('reader').hidden) return;
  $('reader').hidden = true;
  readerReturn?.focus?.();
}

/* -------------------------------------------------------- liens du HUB */

/** Discord et site seulement, en bas de la liste des serveurs. */
function renderLinks() {
  const list = $('socialList');
  list.replaceChildren();

  // Discord d'abord.
  const rang = (l) => (l.icon === 'discord' ? 0 : 1);
  for (const link of state.social.filter((l) => l.icon === 'discord' || l.icon === 'globe').sort((a, b) => rang(a) - rang(b))) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.className = 'link-btn';
    button.title = link.label;
    button.setAttribute('aria-label', link.label);
    button.innerHTML = `${icon(link.icon)}<span>${link.icon === 'discord' ? 'Discord' : 'Site'}</span>`;
    button.onclick = () => api.openExternal(link.url);
    li.append(button);
    list.append(li);
  }
}

/** Glyphes dessines ici pour ne dependre d'aucune police d'icones. */
function icon(name) {
  const paths = {
    // Le logo Discord plein, celui du bouton de l'accueil : reconnu au premier coup d'oeil.
    discord: '<path fill="currentColor" stroke="none" d="M20.3 4.4A19.8 19.8 0 0 0 15.4 3l-.6 1.3a18.3 18.3 0 0 0-5.5 0L8.7 3a19.7 19.7 0 0 0-4.9 1.4C.5 9 .2 13.6.1 18a19.9 19.9 0 0 0 6 3l1.3-2a13 13 0 0 1-2-.9l.4-.3a14.2 14.2 0 0 0 12.1 0l.4.3a13 13 0 0 1-2 .9l1.3 2a19.8 19.8 0 0 0 6-3c.5-5.2-.8-9.7-3.4-13.6zM8 15.3c-1.2 0-2.2-1.1-2.2-2.4s1-2.4 2.2-2.4 2.2 1.1 2.2 2.4-1 2.4-2.2 2.4zm8 0c-1.2 0-2.2-1.1-2.2-2.4s1-2.4 2.2-2.4 2.2 1.1 2.2 2.4-1 2.4-2.2 2.4z"/>',
    globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5a13 13 0 0 1 0 17 13 13 0 0 1 0-17"/>',
    youtube: '<rect x="2.5" y="6" width="19" height="12" rx="4"/><path d="M10.5 9.8l4.5 2.2-4.5 2.2z" fill="currentColor"/>',
    tiktok: '<path d="M14 4v9.5a3.5 3.5 0 1 1-3-3.46"/><path d="M14 4c.4 2.2 1.9 3.6 4 3.8"/>',
    cart: '<path d="M2.5 4H5l2.3 10h9.4L19 7H6"/><circle cx="9" cy="18.5" r="1.4"/><circle cx="16" cy="18.5" r="1.4"/>',
    soundcloud: '<path d="M4 15v-3M7 16v-5M10 16V9M13 16V7.5c3.5-1 7 1 7 4.5a4 4 0 0 1-4 4z"/>',
  };
  return `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${paths[name] || paths.globe}</svg>`;
}

const lockIcon = () => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
  <rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/></svg>`;

/* ---------------------------------------------------------------- fenetre */

/** Icone du bouton : un carre pour agrandir, deux carres pour restaurer. */
function renderMaxButton({ maximized, fullScreen }) {
  const big = maximized || fullScreen;
  const button = $('btnMax');
  button.title = fullScreen ? 'Quitter le plein écran (F11)' : big ? 'Restaurer' : 'Agrandir (F11 : plein écran)';
  button.setAttribute('aria-label', button.title);
  button.innerHTML = `<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3">${
    big ? '<rect x="1" y="3.5" width="7.5" height="7.5"/><path d="M3.5 3.5V1h7.5v7.5H8.5"/>' : '<rect x="1.5" y="1.5" width="9" height="9"/>'
  }</svg>`;
}

/* ------------------------------------------------------------ mise a jour */

function renderUpdate(u) {
  launcherUpdate = u;
  renderStatusBar();
  const bar = $('updateBar');
  bar.hidden = !u || (u.state !== 'downloading' && u.state !== 'ready');
  if (bar.hidden) return;
  bar.classList.toggle('ready', u.state === 'ready');
  $('btnUpdate').hidden = u.state !== 'ready';
  $('btnUpdate').disabled = false;
  $('updateStatus').textContent = u.state === 'ready'
    ? `Version ${u.version} prête. Redémarre le launcher depuis le bandeau en haut.`
    : `Version ${u.version} en cours de téléchargement.`;
  $('updateText').textContent = u.state === 'ready'
    ? `Version ${u.version} prête à installer`
    : `Téléchargement de la version ${u.version}${u.percent ? ` · ${u.percent} %` : ''}`;
  // Ce que la version apporte, lisible avant de redemarrer.
  const notes = Array.isArray(u.notes) ? u.notes : [];
  $('btnUpdateNotes').hidden = !notes.length;
  const box = $('updateNotes');
  box.replaceChildren(Object.assign(document.createElement('h4'), { textContent: `Nouveautés de la version ${u.version}` }), noteList(notes));
  if (!notes.length) box.hidden = true;
}

async function installUpdate() {
  $('btnUpdate').disabled = true;
  $('updateText').textContent = 'Redémarrage…';
  try {
    await api.installUpdate();
  } catch (ex) {
    $('updateText').textContent = clean(ex.message);
    $('btnUpdate').disabled = false;
  }
}

/* ------------------------------------------------------------------ compte */

/**
 * Connexion au launcher : le profil du HUB. Les comptes Minecraft viennent
 * ensuite, dans les parametres ; sans eux on navigue, mais on ne joue pas.
 */
function renderSession() {
  const on = Boolean(state?.loggedIn);
  $('viewBoot').hidden = true;
  $('viewLogin').hidden = on;
  $('viewApp').hidden = !on;
  $('btnAccount').hidden = !on;
  $('btnSearch').hidden = !on;
  $('btnBell').hidden = !on;
  $('btnDrawer').hidden = !on;
  if (!on) { closeDrawer(); closePalette(); return; }

  renderProfile();
  renderAccountChip();
  renderAccountList();
  maybeOnboarding();
}

function renderProfile() {
  const p = state.profile || {};
  $('profileName').textContent = p.username || '';
  $('profileAvatar').hidden = !p.avatar;
  if (p.avatar) $('profileAvatar').src = p.avatar;
}

const TYPES = { mojang: 'compte du HUB', microsoft: 'compte Microsoft', msa: 'compte Microsoft', offline: 'compte fictif' };
const avatarUrl = (uuid) => `https://crafthead.net/avatar/${uuid}/64`;

/** Liste des comptes enregistres, avec bascule et retrait. */
function renderAccountList() {
  const list = $('accountList');
  list.replaceChildren();

  for (const compte of state.accounts || []) {
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'account-row';
    row.setAttribute('aria-current', String(compte.active));

    const img = document.createElement('img');
    img.src = avatarUrl(compte.uuid);
    img.width = 40; img.height = 40; img.alt = '';

    const id = document.createElement('div');
    id.className = 'account-id';
    const nom = document.createElement('strong');
    nom.textContent = compte.username;
    const kind = document.createElement('small');
    kind.textContent = compte.needsLogin ? 'Session à renouveler' : compte.active ? 'Compte utilisé' : TYPES[compte.type] || compte.type;
    if (compte.needsLogin) kind.className = 'warn';
    id.append(nom, kind);

    // Cliquer sur la ligne bascule ; la croix retire. Deux gestes distincts
    // pour ne pas perdre un compte d'un clic malheureux.
    if (!compte.active) {
      nom.remove();
      const choisir = document.createElement('button');
      choisir.className = 'carte-lien';
      choisir.textContent = compte.username;
      choisir.setAttribute('aria-label', `Jouer avec ${compte.username}`);
      choisir.onclick = async () => {
        try { await api.selectAccount(compte.uuid); await recharger(); }
        catch (ex) { alerteCompte(clean(ex.message)); }
      };
      id.prepend(choisir);
    }

    const retirer = document.createElement('button');
    retirer.className = 'remove';
    retirer.textContent = '×';
    retirer.title = `Retirer ${compte.username}`;
    retirer.setAttribute('aria-label', retirer.title);
    retirer.onclick = async (e) => {
      e.stopPropagation();
      await api.removeAccount(compte.uuid);
      await recharger();
    };

    // Session illisible ou expiree : un bouton pour la renouveler, sur place.
    if (compte.needsLogin) {
      const reco = document.createElement('button');
      reco.className = 'ghost small reconnect';
      reco.textContent = 'Reconnecter';
      reco.onclick = (e) => { e.stopPropagation(); ajouterMicrosoft(); };
      row.append(img, id, reco, retirer);
    } else {
      row.append(img, id, retirer);
    }
    li.append(row);
    list.append(li);
  }
  $('noAccount').hidden = (state.accounts || []).length > 0;
}

async function recharger() {
  state = await api.getState();
  renderSession();
  if (!state.loggedIn) { toggleSettings(false); return; }
  renderRail();
  refreshCounts();
  loadFeed();
  // La liste vient du hub et a pu changer : on reste ou l'on etait, et une
  // instance qui a disparu ramene a l'accueil.
  await select(selected?.id ?? 'home');
}

/* ------------------------------------------------------------------ accueil */

const HUB_ACCENT = '#96e9e6';

function showHome() {
  selected = null;
  lastServer = null;
  clearTimeout(statusTimer);
  closeSettingsView();
  closeFeed();
  document.body.classList.remove('vue-serveur');
  closeDiscover();
  renderTabs('home');

  $('home').hidden = false;
  $('hero').hidden = true;
  $('news').hidden = true;
  $('crash').hidden = true;
  $('railHome').setAttribute('aria-current', 'true');
  for (const el of document.querySelectorAll('.tile')) el.setAttribute('aria-current', 'false');

  document.documentElement.style.setProperty('--accent', HUB_ACCENT);
  document.documentElement.style.setProperty('--on-accent', lisibleSur(HUB_ACCENT));
  setScene('url("img/hub-fond.webp")');
  $('instanceMeta').textContent = `Launcher ${state.version}`;

  renderHome();
  renderAccountChip();
  animateIn($('home'));
}

/* --------------------------------------------------- classement des serveurs */

/**
 * Ordre des serveurs, choisi par le joueur et garde sur ce PC : favoris en
 * tete, puis l'ordre du HUB, les derniers joues ou l'ordre alphabetique.
 * L'accueil et le rail suivent le meme ordre.
 */
const SORT_KEY = 'hub.tri';
const FAV_KEY = 'hub.favoris';

const readPref = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const writePref = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* sans stockage, l'ordre revient au defaut */ }
};

const sortMode = () => readPref(SORT_KEY, 'hub');
const favorites = () => readPref(FAV_KEY, []);

function orderedInstances() {
  const favs = favorites();
  const hubRank = new Map(state.instances.map((i, n) => [i.id, n]));
  const by = {
    hub: (a, b) => hubRank.get(a.id) - hubRank.get(b.id),
    recent: (a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0) || hubRank.get(a.id) - hubRank.get(b.id),
    name: (a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }),
  }[sortMode()] || ((a, b) => hubRank.get(a.id) - hubRank.get(b.id));
  return state.instances.filter((i) => enBiblio(i.id)).sort((a, b) => (favs.includes(b.id) - favs.includes(a.id)) || by(a, b));
}

const SORT_LABELS = { hub: 'Ordre du HUB', recent: 'Récents', name: 'A \u2192 Z' };

function renderSortSwitch() {
  $('sortLabel').textContent = SORT_LABELS[sortMode()] || SORT_LABELS.hub;
  for (const b of document.querySelectorAll('.sort-menu button')) {
    b.setAttribute('aria-checked', String(b.dataset.sort === sortMode()));
  }
}

function closeSortMenu() {
  $('sortMenu').hidden = true;
  $('btnSort').setAttribute('aria-expanded', 'false');
}

function setSort(mode) {
  writePref(SORT_KEY, mode);
  renderRail();
  refreshRailSelection();
  renderHome();
  animateIn($('home'));
}

function toggleFavorite(id) {
  const favs = favorites();
  writePref(FAV_KEY, favs.includes(id) ? favs.filter((f) => f !== id) : [...favs, id]);
  renderRail();
  refreshRailSelection();
  renderHome();
}

/** Le rail est redessine : on y remet la selection courante. */
function refreshRailSelection() {
  for (const el of document.querySelectorAll('.tile')) {
    el.setAttribute('aria-current', String(el.dataset.id === selected?.id));
  }
}

/* ---------------------------------------------------------------- carrousel */

/**
 * Une seule rangee de cartes qui defile a l'horizontale. Les fleches n'existent
 * que s'il y a de quoi faire defiler ; la molette defile aussi, et les cartes
 * s'arretent alignees (scroll-snap).
 */
function setupCarousel() {
  const row = $('homeServers');
  const step = () => (row.firstElementChild?.getBoundingClientRect().width || 220) * 2 + 24;
  $('carouselPrev').onclick = () => row.scrollBy({ left: -step(), behavior: 'smooth' });
  $('carouselNext').onclick = () => row.scrollBy({ left: step(), behavior: 'smooth' });
  row.addEventListener('wheel', (e) => {
    if (row.scrollWidth <= row.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault();
    row.scrollBy({ left: e.deltaY, behavior: 'auto' });
  }, { passive: false });
  row.addEventListener('scroll', updateCarouselArrows, { passive: true });
  new ResizeObserver(updateCarouselArrows).observe(row);
  $('btnSort').onclick = (e) => {
    e.stopPropagation();
    const open = $('sortMenu').hidden;
    $('sortMenu').hidden = !open;
    $('btnSort').setAttribute('aria-expanded', String(open));
  };
  for (const b of document.querySelectorAll('.sort-menu button')) {
    b.onclick = () => { closeSortMenu(); setSort(b.dataset.sort); };
  }
  document.addEventListener('click', closeSortMenu);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSortMenu(); });
}

function updateCarouselArrows() {
  const row = $('homeServers');
  const max = row.scrollWidth - row.clientWidth;
  $('carouselPrev').hidden = row.scrollLeft <= 2;
  $('carouselNext').hidden = row.scrollLeft >= max - 2;
}

/* ------------------------------------------------------------ transitions */

/**
 * Decor en fondu enchaine : deux calques se relaient, le nouveau apparait
 * par-dessus l'ancien une fois son image chargee (sinon on verrait un trou
 * noir le temps du chargement).
 */
let sceneLayer = 0;
let sceneWanted = '';

function setScene(value) {
  if (value === sceneWanted) return;
  sceneWanted = value;
  const layers = [$('backdrop'), $('backdrop2')];
  const next = layers[1 - sceneLayer];
  const prev = layers[sceneLayer];
  const show = () => {
    if (sceneWanted !== value) return; // un autre changement est passe entre-temps
    next.style.setProperty('--scene', value);
    next.classList.remove('fade-out');
    prev.classList.add('fade-out');
    sceneLayer = 1 - sceneLayer;
  };
  const url = /^url\("?(.*?)"?\)$/.exec(value);
  if (!url) return show();
  const img = new Image();
  img.onload = img.onerror = show;
  img.src = url[1];
}

/**
 * Entree d'une vue : courte, jouee une seule fois (un rafraichissement ne la
 * relance pas). Une page entiere repart du haut, et rend sa place au clavier
 * si ce qui avait le focus vient de disparaitre.
 */
function animateIn(el) {
  el.classList.remove('vue-in');
  void el.offsetWidth; // relance l'animation meme si la classe etait deja la
  el.classList.add('vue-in');
  clearTimeout(el._entree);
  el._entree = setTimeout(() => el.classList.remove('vue-in'), 700);
  const scene = el.parentElement;
  if (!scene?.classList.contains('stage')) return;
  scene.scrollTo(0, 0);
  requestAnimationFrame(() => {
    const actif = document.activeElement;
    if (fenetreActive() || el.hidden || (actif && actif !== document.body && actif.getClientRects().length)) return;
    const titre = el.querySelector('h1');
    if (!titre) return;
    titre.tabIndex = -1;
    titre.focus({ preventScroll: true });
  });
}

/**
 * Haut de la bibliotheque : une grande image et une seule chose a faire.
 * Sans compte Minecraft, l'ajouter. Sinon le serveur en cours, le dernier joue,
 * ou a defaut le premier de la liste.
 */
function renderNow() {
  const box = $('homeNow');
  gardantFocus(box, () => dessinerScene(box));
  renderHomeActus();
}

/** Serveur mis en avant : celui qui tourne, sinon le dernier joue, sinon le premier. */
function serveurEnAvant() {
  const actif = activity && state.instances.find((i) => i.id === activity.id);
  if (actif) return actif;
  const lib = orderedInstances();
  return [...lib].filter((i) => i.lastPlayed).sort((a, b) => b.lastPlayed - a.lastPlayed)[0] || lib[0] || state.instances[0] || null;
}

function dessinerScene(box) {
  const i = serveurEnAvant();
  const compte = sansCompteMinecraft() && state.instances.length > 0;
  box.hidden = !compte && !i;
  box.replaceChildren();
  if (box.hidden) return;

  const scene = document.createElement('section');
  scene.className = 'scene';
  if (compte) {
    scene.classList.add('scene-compte');
    scene.style.setProperty('--banner', 'url("img/hub-fond.webp")');
    scene.innerHTML = `<div class="scene-corps"><h2 class="scene-titre">Ajoute ton compte Minecraft</h2><div class="scene-ms">${blocMicrosoft()}</div></div>`;
    brancherMicrosoft(scene);
    box.append(scene);
    return;
  }

  habiller(scene, i, '--banner');
  scene.dataset.id = i.id;
  const ici = activity?.id === i.id && activity.phase !== 'done' ? activity.phase : null;
  const b = boutonCarte(i);
  const live = enLigne(i);
  const jour = i.lastPlayed ? quand(i.lastPlayed) : '';
  const infos = [
    live ? `<span class="live">${esc(live)}</span>` : i.server?.host && counts.get(i.id) === null ? '<span class="live non">Serveur hors ligne</span>' : '',
    i.status?.label ? `<span>${esc(i.status.label)}</span>` : '',
    ici ? '' : i.lastPlayed ? `<span>Dernière partie ${esc(/^\d/.test(jour) ? `le ${jour}` : jour)}</span>` : i.tagline ? `<span>${esc(i.tagline)}</span>` : '',
  ].filter(Boolean).join('');
  scene.innerHTML = `
    <div class="scene-corps">
      ${i.logo ? `<img class="scene-logo" src="${esc(i.logo)}" alt="" />` : ''}
      <h2 class="scene-titre">${esc(i.name)}</h2>
      <p class="scene-infos">${infos}</p>
      ${ici === 'install' ? '<p class="scene-suivi" id="sceneSuivi"></p>' : ''}
      <div class="scene-acts">
        ${ici ? '' : `<button class="cle" data-a="play"${b.off ? ' disabled' : ''}>${b.icon ? ic(b.icon, 16) : ''}${esc(bloquee(i) ? 'Ajouter un compte Minecraft' : b.label)}</button>`}
        <button class="${ici ? 'cle' : 'voile-btn'}" data-a="ouvrir">${ici === 'playing' ? 'Voir la partie' : ici ? 'Voir l’avancement' : 'Voir le serveur'}</button>
      </div>
    </div>`;
  const jouerIci = scene.querySelector('[data-a="play"]');
  if (jouerIci) jouerIci.onclick = async () => { await select(i.id); jouer(); };
  scene.querySelector('[data-a="ouvrir"]').onclick = () => select(i.id);
  box.append(scene);
  suivreScene();
}

/** Avancement affiche dans la scene : seul le texte change, a chaque mesure. */
function suivreScene() {
  const p = $('sceneSuivi');
  if (!p || activity?.phase !== 'install') return;
  const a = avancement(activity.progress);
  p.textContent = [enPause ? 'En pause' : activity.repair ? 'Réparation' : 'Installation', `${a.pct} %`, a.reste].filter(Boolean).join(' · ');
}

/** Trois dernieres actualites, sous les serveurs. */
function renderHomeActus() {
  const items = feed.items.slice(0, 3);
  $('homeActus').hidden = !items.length || !state.instances.length;
  const box = $('homeActusListe');
  const seen = seenNews();
  box.replaceChildren(...items.map((item) => {
    const c = newsCard(item, 'ha-carte', seen);
    const t = document.createElement('span');
    t.className = 'ha-titre';
    t.textContent = item.title;
    const texte = document.createElement('span');
    texte.className = 'ha-texte';
    texte.append(newsMeta(item), t);
    const image = document.createElement('span');
    image.className = 'ha-image';
    c.prepend(image);
    c.append(texte);
    return c;
  }));
  $('homeActusTout').onclick = () => showFeed();
}

function renderHome() {
  renderNow();
  // Liste gardee de la derniere fois : le joueur doit savoir qu'elle peut ne plus etre a jour.
  $('homeHello').textContent = state.instancesSource === 'cache' ? 'Dernière liste connue' : '';

  // Bibliotheque vide : tous les serveurs ouverts au joueur, prets a installer.
  const vide = orderedInstances().length === 0;
  $('homeTitle').textContent = vide && state.instances.length ? 'Choisis ton serveur' : 'Bibliothèque';
  $('homeCount').textContent = orderedInstances().length || '';
  $('libTools').hidden = vide;
  const grid = $('homeServers');
  grid.hidden = !state.instances.length;
  grid.closest('.carousel').hidden = grid.hidden;
  renderSortSwitch();

  renderBiblio();
  renderHomeEmpty();
  requestAnimationFrame(updateCarouselArrows);
}

/**
 * Aucun serveur. Deux cas bien distincts pour le joueur : un compte a
 * reconnecter (action possible tout de suite) ou aucun acces ouvert (il faut
 * demander a l'equipe du serveur).
 */
function renderHomeEmpty() {
  const box = $('homeEmpty');
  box.hidden = state.instances.length > 0;
  box.dataset.cas = state.instancesSource;
  if (box.hidden) return;

  const button = $('btnHomeEmpty');
  button.hidden = false;
  button.disabled = false;
  const relire = (libelle) => {
    button.textContent = libelle;
    button.onclick = async () => {
      button.disabled = true;
      button.textContent = 'Recherche…';
      try { await recharger(); } finally { if (!$('homeEmpty').hidden) renderHomeEmpty(); }
    };
  };

  if (!state.hubLinked) {
    $('homeEmptyTitle').textContent = 'Reconnecte ton compte';
    $('homeEmptyText').textContent = '';
    button.textContent = 'Se connecter avec Discord';
    button.onclick = async () => {
      button.disabled = true;
      try { await api.loginHub({}); await recharger(); }
      catch (ex) { $('homeEmptyText').textContent = clean(ex.message); button.disabled = false; }
    };
  } else if (state.instancesSource === 'pending') {
    $('homeEmptyTitle').textContent = 'Chargement de tes serveurs';
    $('homeEmptyText').textContent = '';
    button.hidden = true;
  } else if (state.instancesSource === 'none') {
    $('homeEmptyTitle').textContent = 'Le HUB est injoignable';
    $('homeEmptyText').textContent = 'Vérifie ta connexion internet.';
    relire('Réessayer');
  } else {
    $('homeEmptyTitle').textContent = 'Aucun serveur pour l’instant';
    $('homeEmptyText').textContent = 'Demande un accès sur le Discord du HUB.';
    button.textContent = 'Ouvrir le Discord';
    button.onclick = () => api.openExternal(state.hubDiscord);
  }
}


/**
 * Connexion Microsoft en cours, ou null. Trois endroits la montrent : les
 * parametres, l'accueil guide et la scene de la bibliotheque d'un joueur sans
 * compte. Chacun relit cet etat au lieu de tenir le sien.
 */
let ms = null;

function majMicrosoft() {
  if (!$('onb').hidden && ONB_ETAPES[onbEtape] === 'Compte Minecraft') openOnboarding(onbEtape);
  if (!selected && !$('home').hidden) renderNow();
}

async function ajouterMicrosoft() {
  if (ms?.encours) return;
  $('btnAddMicrosoft').disabled = true;
  noteCompte('Ouverture de la page Microsoft…');
  ms = { encours: true };
  majMicrosoft();

  try {
    await api.loginMicrosoft();
    ms = null;
    await recharger();
    noteCompte('Compte Minecraft ajouté.');
  } catch (ex) {
    const message = clean(ex.message);
    // Une annulation voulue n'est pas une erreur a afficher en rouge.
    const voulue = /annul[ée]e/i.test(message);
    ms = voulue ? null : { erreur: message };
    if (voulue) $('microsoftNote').hidden = true;
    else noteCompte(message, true);
  } finally {
    $('msPairing').hidden = true;
    $('btnAddMicrosoft').disabled = false;
    majMicrosoft();
  }
}

/** Faut-il encore un compte Minecraft pour jouer ? */
const sansCompteMinecraft = () => Boolean(state?.microsoftEnabled) && state.authMode !== 'offline' && !(state.accounts || []).length;

/** Etat de la connexion Microsoft, en HTML : bouton, attente avec son code, ou erreur. */
function blocMicrosoft() {
  if (ms?.encours) {
    return `<p class="attente"><i class="rond" aria-hidden="true"></i>${ms.code ? 'Saisis ce code sur la page Microsoft' : 'Ouverture de la page Microsoft'}</p>
      ${ms.code ? `<div class="code-box"><span>${esc(ms.code)}</span><small>${esc(ms.url)}</small></div>` : ''}
      <div class="login-suite"><button class="dc-btn ghost" data-ms="annuler">Annuler</button></div>`;
  }
  return `${ms?.erreur ? `<p class="error" role="alert">${esc(ms.erreur)}</p>` : ''}<button class="cle" data-ms="ajouter">${LOGO_MS}${ms?.erreur ? 'Réessayer' : 'Se connecter avec Microsoft'}</button>`;
}

const LOGO_MS = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M0 0h7.5v7.5H0zM8.5 0H16v7.5H8.5zM0 8.5h7.5V16H0zM8.5 8.5H16V16H8.5z"/></svg>';

function brancherMicrosoft(boite) {
  const code = boite.querySelector('.code-box');
  if (code && ms?.code) ajouterCopie(code, ms.code);
  for (const b of boite.querySelectorAll('[data-ms]')) {
    b.onclick = () => (b.dataset.ms === 'annuler' ? api.cancelMicrosoft() : ajouterMicrosoft());
  }
}

/** Une erreur doit se voir : le gris d'une note d'information ne suffit pas. */
function noteCompte(message, erreur = false) {
  const n = $('microsoftNote');
  n.hidden = false;
  n.textContent = message;
  n.classList.toggle('error', erreur);
}

const alerteCompte = (message) => noteCompte(message, true);

/* -------------------------------------------------------------- parametres */

let settingsOpen = false;

/**
 * Les parametres prennent la place de la scene, les rails restent : on garde
 * ses reperes, et fermer ramene exactement ou l'on etait.
 */
function toggleSettings(open, tab) {
  settingsOpen = open;
  $('settings').hidden = !open;
  renderTabs(open ? 'settings' : pageCourante());
  const actus = document.body.classList.contains('vue-actus');
  const decouverte = document.body.classList.contains('vue-decouverte');
  $('feed').hidden = open || !actus;
  $('discover').hidden = open || !decouverte;
  $('friendsView').hidden = open || !document.body.classList.contains('vue-amis');
  $('accountView').hidden = open || !document.body.classList.contains('vue-compte');
  $('home').hidden = open || Boolean(selected) || actus || decouverte || document.body.classList.contains('vue-amis') || document.body.classList.contains('vue-compte');
  $('hero').hidden = open || !selected;
  $('news').hidden = open || !selected || !$('news').childElementCount;
  if (!open) return;
  animateIn($('settings'));

  $('crash').hidden = true;
  showTab(tab || currentTab);
  // Le dossier du jeu depend du serveur choisi ; depuis l'accueil, il n'y en a pas.
  $('btnOpenGameDir').disabled = !selected;
  $('gameDirText').textContent = selected
    ? selected.name
    : 'Aucun serveur choisi';
  $('versionText').textContent = `Version ${state.version}`;
}

/** Referme la vue sans toucher au reste : select() et l'accueil gerent l'affichage. */
function closeSettingsView() {
  settingsOpen = false;
  $('settings').hidden = true;
  renderTabs(pageCourante());
}

let currentTab = 'comptes';

function showTab(tab) {
  currentTab = tab;
  if (tab === 'apparence') renderAppearance();
  if (tab === 'launcher') renderGeneralExtra();
  if (tab === 'notifs') renderNotifsPanel();
  if (tab === 'majs') renderMajsPanel();
  if (tab === 'dl') renderDlPanel();
  if (tab === 'materiel') renderMaterielPanel();
  for (const b of document.querySelectorAll('.settings-nav button')) {
    b.setAttribute('aria-current', String(b.dataset.tab === tab));
  }
  for (const panel of document.querySelectorAll('.settings-panel')) {
    panel.hidden = panel.dataset.panel !== tab;
    if (!panel.hidden) animateIn(panel);
  }
}

async function checkUpdate() {
  const button = $('btnCheckUpdate');
  button.disabled = true;
  $('updateStatus').textContent = 'Recherche…';
  try {
    const u = await api.checkUpdate();
    const messages = {
      dev: 'Indisponible en développement',
      latest: 'À jour',
      downloading: `Version ${u.version} en cours de téléchargement.`,
      ready: `Version ${u.version} prête. Redémarre le launcher depuis le bandeau en haut.`,
    };
    $('updateStatus').textContent = messages[u.state] || '';
  } catch {
    $('updateStatus').textContent = 'Le serveur de mises à jour ne répond pas.';
  } finally {
    button.disabled = false;
  }
}

/**
 * Capsule du haut : la tete et le pseudo du compte qui jouera le serveur
 * affiche. Sur l'accueil, le compte actif.
 */
function renderAccountChip() {
  const who = selected?.player || state.account;
  const chip = $('btnAccount');
  chip.classList.toggle('empty', !who);
  $('avatar').hidden = !who;
  if (!who) {
    // Sans compte Minecraft, la capsule devient l'invitation a en ajouter un.
    $('accountName').textContent = '+ Compte Minecraft';
    chip.title = 'Ajouter un compte Minecraft';
  } else {
    $('avatar').src = avatarUrl(who.uuid);
    $('accountName').textContent = who.username;
    chip.title = `${who.username} (${TYPES[who.type] || 'compte'}) : gérer les comptes`;
  }
  chip.setAttribute('aria-label', chip.title);
}

/* ----------------------------------------------------------------- actions */

/** Connexion par le hub : boucle locale, ou code a saisir en repli. */
async function connectHub(options) {
  const err = $('loginError');
  err.hidden = true;
  $('btnDiscord').disabled = true;

  try {
    await api.loginHub(options);
    // Etat complet relu : la liste des instances arrive avec la connexion.
    await recharger();
  } catch (ex) {
    // Un nouveau clic annule la demande precedente : ce n'est pas une erreur a montrer.
    if (clean(ex.message) === 'Annulé') return;
    err.hidden = false;
    err.textContent = clean(ex.message);
    resetPairing();
  }
}

function resetPairing() {
  $('pairingWait').hidden = true;
  $('pairingCode').hidden = true;
  $('btnUseCode').hidden = false;
  $('btnDiscord').disabled = false;
  if (!$('viewLogin').hidden) $('btnDiscord').focus();
}

/** Bouton « Copier » sous un code a saisir ailleurs. */
function ajouterCopie(boite, code) {
  boite.querySelector('.copier')?.remove();
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'dc-btn copier';
  b.textContent = 'Copier le code';
  b.onclick = async () => {
    try { await navigator.clipboard.writeText(code); b.textContent = 'Code copié'; } catch { b.textContent = 'Copie refusée'; }
    setTimeout(() => { if (b.isConnected) b.textContent = 'Copier le code'; }, 2000);
  };
  boite.append(b);
}

async function onLogin(e) {
  e.preventDefault();
  const err = $('loginError');
  err.hidden = true;
  try {
    await api.login({ email: $('email').value, password: $('password').value });
    await recharger();
  } catch (ex) {
    err.hidden = false;
    err.textContent = clean(ex.message);
  }
}

/**
 * Ce que le launcher est en train de faire, et pour quel serveur :
 * `install` (verification et telechargements), `starting` (Java lance, fenetre
 * du jeu pas encore ouverte), `playing`, ou `done` (reparation terminee). Tout
 * l'affichage en decoule, sur la page du serveur comme dans la liste : changer
 * de serveur pendant une installation ne promene plus la barre d'une page a
 * l'autre.
 */
let activity = null;
let playTimer = null;

/** Etapes de la barre : celles de l'installation, plus le demarrage du jeu. */
const STEP_COUNT = 6;

async function play(options) {
  if (bloquee(selected)) {
    // Aucun compte : le bouton dit « Ajouter un compte Minecraft », on l'ouvre sans second clic.
    const direct = sansCompteMinecraft();
    toggleSettings(true, 'comptes');
    if (direct) { ajouterMicrosoft(); return; }
    const cible = $('btnAddMicrosoft');
    cible.focus();
    cible.classList.add('pulse');
    setTimeout(() => cible.classList.remove('pulse'), 1600);
    return;
  }
  if (activity && activity.phase !== 'done') return;

  const id = selected.id;
  ajouterBiblio(id);
  hideGuide();
  activity = {
    id,
    phase: 'install',
    repair: Boolean(options.repair),
    only: Boolean(options.only),
    progress: { index: 0, percent: null, label: options.repair ? 'Vérification complète' : 'Préparation' },
  };
  renderActivity();

  let result;
  try {
    result = await api.play({ ...options, id });
  } catch (ex) {
    result = { ok: false, guide: { title: 'Le lancement a échoué', text: clean(ex.message), action: 'diagnostic' } };
  }

  if (result?.annule) {
    activity = null;
    enPause = false;
    sessionLog.unshift({ t: heure(), text: `${nomDe(id)} : installation annulée` });
    renderActivity();
  } else if (result && result.ok === false) {
    activity = null;
    renderActivity();
    // Rien n'a tourne cote jeu : c'est le journal du launcher qui dit pourquoi.
    guideLog = 'launcher';
    showGuide(result.guide);
  } else if (result?.repaired || result?.installed) {
    if (result.repaired && result.bilan) {
      const b = result.bilan;
      const texte = b.remplaces ? `${b.remplaces} fichier${b.remplaces > 1 ? 's' : ''} remplacé${b.remplaces > 1 ? 's' : ''}` : 'Tout était en ordre';
      sessionLog.unshift({ t: heure(), text: `${nomDe(id)} : vérification, ${texte.toLowerCase()}${b.gardes ? `, ${b.gardes} réglage${b.gardes > 1 ? 's' : ''} gardé${b.gardes > 1 ? 's' : ''}` : ''}` });
      ajouterNotif('majs', `${nomDe(id)} vérifié`, texte, id);
    }
    // Reparation ou installation seule : on dit que c'est fait, le bouton Jouer reste au joueur.
    const instance = state.instances.find((i) => i.id === id);
    if (instance) instance.installed = true;
    activity = { id, phase: 'done', installed: Boolean(result.installed) };
    renderActivity();
    const fini = activity;
    setTimeout(() => { if (activity === fini) { activity = null; renderActivity(); } }, result.installed ? 12000 : 6000);
  } else if (result?.ok) {
    const instance = state.instances.find((i) => i.id === id);
    if (instance) { instance.installed = true; instance.lastPlayed = Date.now(); }
  }
}

function onProgress(p) {
  if (!activity || activity.phase !== 'install' || (p.instance && p.instance !== activity.id)) return;
  activity.progress = p;
  if (selected?.id === activity.id) renderProgress();
  suivreScene();
  if (p.speed > 0) { debits.push(p.speed); if (debits.length > 60) debits.shift(); }
  renderStatusBar();
}

function onGameEvent(ev) {
  if (ev.type === 'telemetry') { ajouterMesure(ev); return; }
  if (ev.type === 'console') { ajouterConsole(ev.text); return; }
  if (ev.type === 'started') { consoleLignes = []; perf = null; session = { id: ev.instance, pid: ev.pid, debut: Date.now(), fin: null, code: null }; }
  if (ev.type === 'exit' || ev.type === 'crash') {
    if (session?.id === ev.instance) { session.fin = Date.now(); session.code = ev.type === 'crash' ? 'plantage' : ev.code; }
    renderPerf();
    if ($('perfTo')?.isConnected) peindrePerf();
  }
  if (ev.type === 'prepared') {
    sessionLog.unshift({ t: heure(), text: `${nomDe(ev.instance)} : version ${ev.build} prête pour le prochain lancement` });
    ajouterNotif('majs', `${nomDe(ev.instance)} : version ${ev.build} prête`, `${ev.fichiers} fichier${ev.fichiers > 1 ? 's' : ''} déjà téléchargé${ev.fichiers > 1 ? 's' : ''}`, ev.instance);
    return;
  }
  if (ev.type === 'whatsnew') {
    const inst = state.instances.find((i) => i.id === ev.instance);
    if (inst) inst.installedBuild = ev.build;
    if (selected?.id === ev.instance) renderPackNews();
    const deja = notesVues()[ev.instance] || 0;
    const neuves = ev.notes.filter((n) => n.build > deja);
    marquerVues(ev.instance, ev.build);
    if (!neuves.length) return;
    const many = neuves.length > 1;
    showWhatsNew(`Quoi de neuf sur ${ev.name}`, neuves.map((n) => ({ title: many ? `Version ${n.build}` : '', lines: noteLines(n.note) })));
    return;
  }

  if (ev.type === 'started') {
    activity = { id: ev.instance, phase: 'starting' };
    renderActivity();
  }

  if (ev.type === 'window') {
    activity = { id: ev.instance, phase: 'playing', since: ev.since || Date.now() };
    renderActivity();
  }

  if (ev.type === 'exit' || ev.type === 'crash') {
    const id = ev.instance;
    const joue = state.instances.find((i) => i.id === id);
    if (joue && typeof ev.playtime === 'number') { joue.playtime = ev.playtime; joue.lastPlayed = ev.lastPlayed || joue.lastPlayed; }
    activity = null;
    renderActivity();
    if (!selected && !$('home').hidden) renderNow();
    // Le message concerne un serveur precis : on y ramene le joueur s'il regardait ailleurs.
    const show = () => {
      guideLog = ev.type === 'crash' ? 'plantage' : 'jeu';
      if (ev.type === 'crash') {
        // L'explication d'abord : le rapport brut ne parle qu'aux developpeurs.
        showGuide(ev.guide || {
          title: 'Le jeu a planté',
          text: 'Cause non reconnue. Envoie le rapport (détails techniques) à l’équipe du serveur.',
          action: 'diagnostic',
        }, ev.report);
      } else if (ev.code !== 0 && ev.code !== null) {
        showGuide(ev.guide || {
          title: 'Le jeu s’est arrêté',
          text: `Code de sortie ${ev.code}.`,
          action: 'diagnostic',
        }, ev.tail);
      }
    };
    if (ev.type === 'crash' || (ev.code !== 0 && ev.code !== null)) {
      if (selected?.id !== id && state.instances.some((i) => i.id === id)) select(id).then(show);
      else show();
    }
    // Le compteur de joueurs a change : le notre en moins.
    refreshCounts();
  }
}

/* --------------------------------------------------- affichage de l'activite */

const nf = (n) => n.toLocaleString('fr-FR');

function taille(octets) {
  if (octets < 1048576) return `${nf(Math.max(1, Math.round(octets / 1024)))} Ko`;
  const mo = octets / 1048576;
  return mo < 1000 ? `${nf(Math.round(mo * 10) / 10)} Mo` : `${nf(Math.round(mo / 102.4) / 10)} Go`;
}

/** Duree approximative, comme on la dirait : « 40 s », « 3 min ». */
function duree(secondes) {
  if (secondes < 60) return `${Math.max(5, Math.ceil(secondes / 5) * 5)} s`;
  return `${Math.ceil(secondes / 60)} min`;
}

function depuis(ms) {
  const min = Math.floor((Date.now() - ms) / 60000);
  if (min < 1) return 'depuis moins d’une minute';
  if (min < 60) return `depuis ${min} min`;
  return `depuis ${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

/**
 * Un seul pourcentage pour tout le launcher, toutes etapes comprises : la page,
 * la barre du bas et le tiroir disaient trois chiffres differents.
 */
function avancement(p) {
  const pct = Math.min(100, Math.round(((p.index + (p.percent || 0) / 100) / STEP_COUNT) * 100));
  return { pct, reste: p.remaining && !p.stalled ? `environ ${duree(p.remaining)}` : '' };
}

/** Barre en six segments : les etapes passees pleines, la courante a sa mesure, ou animee faute de mesure. */
function renderSteps(index, percent) {
  const box = $('progressSteps');
  if (box.childElementCount !== STEP_COUNT) {
    box.replaceChildren(...Array.from({ length: STEP_COUNT }, () => {
      const seg = document.createElement('i');
      seg.append(document.createElement('b'));
      return seg;
    }));
  }
  [...box.children].forEach((seg, i) => {
    seg.className = i < index ? 'done' : i === index ? (percent === null ? 'run wait' : 'run') : '';
    // Mise a l'echelle plutot que largeur : rien a remettre en page a chaque mesure.
    seg.firstChild.style.transform = `scaleX(${i < index ? 1 : i === index && percent !== null ? percent / 100 : 0})`;
  });
  const pct = Math.min(100, Math.round(((index + (percent || 0) / 100) / STEP_COUNT) * 100));
  box.setAttribute('aria-valuenow', String(pct));
}

function renderProgress() {
  const p = activity.progress;
  const a = avancement(p);
  $('progressLabel').textContent = enPause ? 'En pause' : p.label;
  $('progressPct').textContent = `${a.pct} %`;
  $('progressPause').textContent = enPause ? 'Reprendre' : 'Pause';
  $('progressBox').classList.toggle('en-pause', enPause);
  renderSteps(p.index, p.percent);

  const foot = $('progressDetail');
  foot.classList.toggle('warn', Boolean(p.stalled || p.slow) && !enPause);
  if (p.stalled && !enPause) {
    foot.textContent = 'Le téléchargement ne reçoit plus rien. Vérifie ta connexion, le launcher réessaie.';
    return;
  }
  const parts = [];
  if (a.reste && !enPause) parts.push(a.reste.replace('environ', 'Environ'));
  if (p.slow && !enPause) parts.push(`Connexion lente (${taille(p.speed)}/s)`);
  else if (p.speed > 20000 && !enPause) parts.push(`${taille(p.speed)}/s`);
  if (p.files && p.files.total > 1) parts.push(`${nf(p.files.done)} fichiers sur ${nf(p.files.total)}`);
  foot.textContent = parts.join(' · ');
}

async function basculerPause() {
  enPause = !enPause;
  await api.pauseInstall?.(enPause);
  sessionLog.unshift({ t: heure(), text: enPause ? 'Téléchargements en pause' : 'Téléchargements repris' });
  renderStatusBar();
  suivreScene();
  if (activity?.phase === 'install' && selected?.id === activity.id) renderProgress();
}

/** Deux clics pour annuler : le premier demande confirmation sur le bouton meme. */
async function annulerInstall(b) {
  if (b.dataset.arme !== '1') {
    b.dataset.arme = '1';
    b.textContent = 'Confirmer';
    setTimeout(() => { if (b.isConnected) { delete b.dataset.arme; b.textContent = 'Annuler'; } }, 5000);
    return;
  }
  delete b.dataset.arme;
  b.textContent = 'Annuler';
  await api.cancelInstall?.();
}

/**
 * Met la page du serveur et la liste en accord avec `activity`. Appele a
 * chaque changement d'etat et a chaque changement de serveur.
 */
function renderActivity() {
  clearInterval(playTimer);
  journaliser();
  renderStatusBar();
  for (const instance of state?.instances || []) renderLive(instance);
  if (!selected) {
    // Depuis la bibliotheque, les cartes disent aussi ce qui tourne.
    if (state && !$('home').hidden) { renderNow(); renderBiblio(); }
    renderCadreActivite();
    return;
  }
  renderHeroExtras();

  renderServerSide();
  renderPerf();
  const here = activity?.id === selected.id;
  const elsewhere = activity && !here && activity.phase !== 'done';
  const phase = here ? activity.phase : null;
  const busy = phase === 'install' || phase === 'starting' || phase === 'playing';
  const play = $('btnPlay');
  const box = $('progressBox');
  const note = $('busyNote');

  renderPlayer();
  play.classList.toggle('busy', phase === 'install' || phase === 'starting');
  play.classList.toggle('ingame', phase === 'playing');
  // Pendant une installation la barre dit tout : un bouton gris a cote n'apporte rien.
  play.hidden = phase === 'install' || phase === 'starting';
  if (phase === 'playing') {
    // En jeu, le bouton arrete la partie : deux clics, un clic perdu ne coupe rien.
    play.disabled = false;
    play.textContent = arretArme ? 'Confirmer l’arrêt' : 'Arrêter le jeu';
  } else if (busy) {
    play.disabled = true;
    play.textContent = activity.repair ? 'Réparation…' : phase === 'starting' ? 'Démarrage…' : activity.only ? 'Installation…' : 'Préparation…';
  } else if (elsewhere) {
    play.disabled = true;
  }

  // Le menu du serveur reste ouvert a qui est en jeu : c'est la qu'on force l'arret.
  $('btnInstance').disabled = phase === 'install' || phase === 'starting' || Boolean(elsewhere);
  $('menuStop').hidden = phase !== 'playing';
  $('menuRepair').disabled = phase === 'playing';
  $('menuImport').disabled = phase === 'playing';

  box.hidden = !(phase === 'install' || phase === 'starting' || phase === 'done');
  box.classList.toggle('finished', phase === 'done');
  $('progressActs').hidden = phase !== 'install';
  if (phase === 'install') {
    renderProgress();
  } else if (phase === 'starting') {
    $('progressLabel').textContent = 'Démarrage de Minecraft';
    $('progressPct').textContent = '';
    renderSteps(STEP_COUNT - 1, null);
    $('progressDetail').classList.remove('warn');
    $('progressDetail').textContent = 'La fenêtre du jeu arrive';
  } else if (phase === 'done') {
    $('progressLabel').textContent = activity.installed ? 'Installation terminée' : 'Fichiers vérifiés et réparés';
    $('progressPct').textContent = '';
    renderSteps(STEP_COUNT, null);
    $('progressDetail').classList.remove('warn');
    $('progressDetail').textContent = activity.installed
      ? 'Tu peux jouer.'
      : 'Tout est en ordre.';
  }

  note.hidden = !(phase === 'playing' || elsewhere);
  if (phase === 'playing') {
    const tick = () => { note.textContent = `En jeu ${depuis(activity.since)}`; };
    tick();
    playTimer = setInterval(tick, 30000);
  } else if (elsewhere) {
    const autre = state.instances.find((i) => i.id === activity.id)?.name || 'Un autre serveur';
    note.textContent = activity.phase === 'playing'
      ? `${autre} est en jeu. Ferme la partie pour lancer ce serveur.`
      : `${autre} se prépare. Attends la fin pour lancer ce serveur.`;
  }
}

/* ------------------------------------------------------- messages guides */

const ACTIONS = {
  memoire: { label: 'Régler la mémoire', run: () => pointTo('jeu', $('ram')) },
  comptes: {
    label: 'Gérer les comptes',
    run: () => pointTo('comptes', $('btnAddMicrosoft')),
  },
  diagnostic: { label: 'Lancer le diagnostic', run: () => { toggleSettings(true, 'diagnostic'); runDiagnostic(); } },
  reparer: { label: 'Réparer', run: () => play({ repair: true }) },
  reessayer: { label: 'Réessayer', run: () => jouer() },
  mods: { label: 'Ouvrir la fenêtre Mods', run: () => openMods() },
  video: {
    label: 'Réinitialiser l’affichage',
    run: async () => {
      if (!selected) return;
      jeuReglages = await api.resetVideo?.(selected.id).catch(() => null) || jeuReglages;
      hideGuide();
      sessionLog.unshift({ t: heure(), text: `${selected.name} : affichage réinitialisé, shaders coupés` });
      ajouterNotif('majs', 'Affichage réinitialisé', `${selected.name} : réglages prudents, shaders coupés`, selected.id);
    },
  },
  plus_ram: {
    label: 'Ajouter 2 Go de mémoire',
    run: async () => {
      const max = Number($('ram').max) || 16;
      const v = Math.min(max, (Number($('ram').value) || 4) + 2);
      $('ram').value = v; $('ramValue').textContent = `${v} Go`;
      await api.setRam({ max: v });
      hideGuide();
      sessionLog.unshift({ t: heure(), text: `Mémoire allouée : ${v} Go` });
    },
  },
};

function showGuide(g, details) {
  if (!g) return;
  $('guide').hidden = false;
  $('guideTitle').textContent = g.title;
  $('guideText').textContent = g.text;
  const action = ACTIONS[g.action];
  const button = $('btnGuideAction');
  button.hidden = !action;
  if (action) {
    button.textContent = action.label;
    button.onclick = action.run;
  }
  // Pas deux boutons pour la meme action.
  $('btnGuideRepair').hidden = g.action === 'reparer';
  document.querySelector('.stage').scrollTo(0, 0);
  $('crash').textContent = details || '';
  $('crash').hidden = true;
  $('btnGuideDetails').hidden = !details;
  $('btnGuideDetails').textContent = 'Voir les détails techniques';
}

function hideGuide() {
  $('guide').hidden = true;
  $('crash').hidden = true;
}

/** Ouvre la bonne section des parametres et fait clignoter ce qu'il faut toucher. */
function pointTo(tab, el) {
  toggleSettings(true, tab);
  if (!el) return;
  const target = el.closest('.settings-card') || el;
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  target.classList.add('pulse');
  setTimeout(() => target.classList.remove('pulse'), 1600);
}

/* --------------------------------------------------------------- journaux */

/**
 * Journaux du serveur affiche : le jeu (latest.log, relu toutes les deux
 * secondes tant qu'il tourne), le dernier plantage, le launcher. « Partager »
 * publie le journal sur le HUB (une page hubdurp.fr/journal/...) : le joueur
 * colle un lien au lieu de chercher un fichier, et peut le retirer ensuite.
 */
let guideLog = 'jeu';
let logsFor = null;
let logsKey = 'jeu';
let logsList = [];
let logsText = '';
let logsTimer = null;

/* ------------------------------------------------------------------ mods */

/**
 * Page Mods d'un serveur : ses mods optionnels (un interrupteur chacun), puis
 * les mods du joueur s'il les permet (ajout par le selecteur, par glisser
 * deposer, ou en ouvrant le dossier). Tout s'applique au lancement suivant.
 */
let modsFor = null;

function setupMods() {
  $('modsClose').onclick = closeMods;
  $('mods').onclick = (e) => { if (e.target === $('mods')) closeMods(); };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('mods').hidden) closeMods(); });
  $('modsFolder').onclick = () => api.openModsFolder(modsFor).catch(() => {});
  $('modsAdd').onclick = () => addMods(null);
  $('modsUpdateAll').onclick = () => updateMods(null, $('modsUpdateAll'));
  for (const b of document.querySelectorAll('#modsTabs button')) b.onclick = () => showModsKind(b.dataset.kind);
  $('packsFolder').onclick = () => api.openPacksFolder(modsFor, modsKind).catch(() => {});
  $('packsAdd').onclick = () => addPacks(null);
  $('packsSource').onchange = () => showPackSource();
  $('packsImportGo').onclick = importPacks;

  // Glisser deposer de fichiers .jar depuis l'explorateur.
  const card = $('mods').querySelector('.mods-card');
  let depth = 0;
  const canDrop = () => (modsKind === 'mods' ? !$('modsCustomSection').hidden && !$('modsCustomActions').hidden && !$('modsAdd').disabled : true);
  card.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files') || !canDrop()) return;
    e.preventDefault();
    depth++;
    $('modsDrop').hidden = false;
  });
  card.addEventListener('dragover', (e) => { if (canDrop()) e.preventDefault(); });
  card.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) $('modsDrop').hidden = true; });
  card.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    $('modsDrop').hidden = true;
    if (!canDrop()) return;
    const files = [...(e.dataTransfer?.files || [])].map((f) => { try { return api.pathOf(f); } catch { return null; } }).filter(Boolean);
    if (files.length) (modsKind === 'mods' ? addMods(files) : addPacks(files));
  });
}

async function openMods(kind = 'mods') {
  if (!selected) return;
  modsFor = selected.id;
  modUpd = {};
  modsLast = null;
  $('modsTitle').textContent = selected.name;
  $('modsNote').textContent = 'Lecture…';
  $('modsResult').hidden = true;
  $('modsUpdate').hidden = true;
  $('modsOptional').replaceChildren();
  $('modsCustom').replaceChildren();
  $('mods').hidden = false;
  showModsKind(kind);
  try {
    const v = await api.modsView(modsFor);
    paintMods(v);
    if (v.allowCustom && v.custom.length) checkModUpdates();
  } catch (ex) {
    $('modsNote').textContent = clean(ex.message);
  }
}

/** Onglets de la fenetre : mods, packs de textures, shaders. */
let modsKind = 'mods';

function showModsKind(kind) {
  modsKind = kind;
  for (const b of document.querySelectorAll('#modsTabs button')) b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
  $('modsBody').hidden = kind !== 'mods';
  $('packsPane').hidden = kind === 'mods';
  $('modsDropText').textContent = kind === 'mods'
    ? 'Dépose tes fichiers .jar ici'
    : `Dépose tes ${kind === 'shaders' ? 'shaders' : 'packs'} (.zip ou dossier) ici`;
  if (kind === 'mods') { if (modsLast) paintMods(modsLast); } else openPacks(kind);
}

function closeMods() {
  $('mods').hidden = true;
  modsFor = null;
}

function modsSwitch(checked, label, onChange) {
  const wrap = document.createElement('label');
  wrap.className = 'switch';
  const input = Object.assign(document.createElement('input'), { type: 'checkbox', checked });
  input.setAttribute('aria-label', label);
  input.onchange = () => onChange(input);
  wrap.append(input, document.createElement('span'));
  return wrap;
}

function modsItem({ name, version, description, problem, enabled }) {
  const li = document.createElement('li');
  li.className = `mods-item${enabled ? '' : ' off'}`;
  const text = document.createElement('div');
  text.className = 'mods-item-text';
  const title = document.createElement('span');
  title.className = 'mods-item-name';
  title.textContent = name;
  if (version) title.append(Object.assign(document.createElement('small'), { textContent: version }));
  text.append(title);
  if (description) text.append(Object.assign(document.createElement('span'), { className: 'mods-item-desc', textContent: description }));
  if (problem) text.append(Object.assign(document.createElement('span'), { className: 'mods-item-problem', textContent: problem }));
  li.append(text);
  return li;
}

/** Un changement refuse (jeu ouvert...) remet l'interrupteur et dit pourquoi. */
async function modsChange(input, call) {
  const id = modsFor;
  input.disabled = true;
  try {
    const view = await call();
    if (modsFor === id) paintMods(view);
  } catch (ex) {
    input.checked = !input.checked;
    input.disabled = false;
    modsMessage(clean(ex.message), true);
  }
}

function modsMessage(text, error = false) {
  const box = $('modsResult');
  box.textContent = text;
  box.className = `mods-result${error ? ' error' : ''}`;
  box.hidden = !text;
}

function paintMods(v) {
  modsLast = v;
  if (modsKind !== 'mods') return;
  const notes = [];
  if (v.running) notes.push('Ferme le jeu pour changer ses mods');
  else notes.push('Appliqué au prochain lancement');
  if (v.offline) notes.push('Dernière liste connue');
  $('modsNote').textContent = notes.join(' · ');

  const opt = $('modsOptional');
  opt.replaceChildren();
  $('modsOptionalHint').textContent = v.optional.length
    ? 'Facultatifs'
    : 'Ce serveur ne propose pas de mod facultatif.';
  for (const m of v.optional) {
    const li = modsItem(m);
    li.append(modsSwitch(m.enabled, `${m.name} : ${m.enabled ? 'activé' : 'désactivé'}`, (input) =>
      modsChange(input, () => api.setOptionalMod(modsFor, m.key, input.checked))));
    if (v.running) li.querySelector('input').disabled = true;
    opt.append(li);
  }

  const mine = $('modsCustom');
  mine.replaceChildren();
  $('modsCustomActions').hidden = !v.allowCustom;
  $('modsAdd').disabled = v.running;
  if (!v.allowCustom) {
    $('modsCustomHint').textContent = v.custom.length
      ? 'Mods personnels refusés par ce serveur, non chargés.'
      : 'Ce serveur n’accepte pas de mods personnels.';
  } else {
    $('modsCustomHint').textContent = 'Mods Fabric pour Minecraft ' + (selected?.minecraft || '') + '.';
  }
  paintAllowed(v);
  if (!v.custom.length && v.allowCustom) {
    mine.append(Object.assign(document.createElement('li'), { className: 'mods-empty', textContent: 'Aucun mod personnel pour l’instant.' }));
  }
  for (const m of v.custom) {
    const li = modsItem({ ...m, enabled: m.enabled && v.allowCustom && !m.problem });
    const remove = Object.assign(document.createElement('button'), { className: 'linklike', textContent: 'Retirer' });
    remove.onclick = async () => {
      remove.disabled = true;
      try { paintMods(await api.removeMod(modsFor, m.file)); modsMessage(`${m.name} est parti à la corbeille.`); } catch (ex) { remove.disabled = false; modsMessage(clean(ex.message), true); }
    };
    if (v.running) remove.disabled = true;
    // Mise a jour trouvee sur Modrinth pour ce fichier.
    const upd = modUpd[m.file];
    if (upd && v.allowCustom) {
      const b = Object.assign(document.createElement('button'), { className: 'linklike upd', textContent: `Mettre à jour (${upd.version})` });
      b.disabled = v.running;
      b.onclick = () => updateMods(m.file, b);
      li.append(b);
    }
    li.append(remove, modsSwitch(m.enabled, `${m.name} : ${m.enabled ? 'activé' : 'désactivé'}`, (input) =>
      modsChange(input, () => api.toggleMod(modsFor, m.file, input.checked))));
    if (v.running) li.querySelector('input').disabled = true;
    mine.append(li);
  }
}

/** Liste des mods permis par le serveur, repliee sous la consigne. */
function paintAllowed(v) {
  const box = $('modsAllowed');
  const list = v.allowCustom && Array.isArray(v.allowed) ? v.allowed : null;
  box.hidden = !list;
  if (!list) return;
  $('modsAllowedSummary').textContent = list.length
    ? `Voir les ${list.length} mod${list.length > 1 ? 's' : ''} permis`
    : 'Aucun mod n’est encore permis par ce serveur';
  const ul = $('modsAllowedList');
  ul.replaceChildren();
  for (const m of list) {
    const li = Object.assign(document.createElement('li'), { textContent: m.name });
    if (m.version) li.append(Object.assign(document.createElement('small'), { textContent: m.version }));
    ul.append(li);
  }
}

async function addMods(files) {
  const id = modsFor;
  $('modsAdd').disabled = true;
  try {
    const r = await api.addMods(id, files);
    if (modsFor !== id) return;
    paintMods(r.view);
    const parts = [];
    const nouveaux = r.added.filter((a) => !a.updated).length;
    const majs = r.added.length - nouveaux;
    if (nouveaux) parts.push(`${nouveaux} mod${nouveaux > 1 ? 's' : ''} ajouté${nouveaux > 1 ? 's' : ''}`);
    if (majs) parts.push(`${majs} mis à jour`);
    for (const x of r.refused) parts.push(`${x.name} refusé : ${x.reason}`);
    modsMessage(parts.length ? `${parts.join('. ')}.` : '', r.refused.length > 0 && !r.added.length);
  } catch (ex) {
    modsMessage(clean(ex.message), true);
  } finally {
    if (modsFor === id) $('modsAdd').disabled = false;
  }
}

/* --------------------------------------- mods personnels : mises a jour */

let modUpd = {};
let modsLast = null;

async function checkModUpdates() {
  const id = modsFor;
  $('modsUpdate').hidden = false;
  $('modsUpdateAll').hidden = true;
  $('modsUpdateText').textContent = 'Recherche de mises à jour sur Modrinth…';
  try {
    const found = await api.modUpdates(id);
    if (modsFor !== id) return;
    modUpd = found || {};
    const n = Object.keys(modUpd).length;
    $('modsUpdateText').textContent = n
      ? `${n} mise${n > 1 ? 's' : ''} à jour disponible${n > 1 ? 's' : ''} sur Modrinth`
      : 'Tes mods Modrinth sont à jour.';
    $('modsUpdateAll').hidden = n < 2;
    if (modsLast) paintMods(modsLast);
  } catch {
    if (modsFor === id) $('modsUpdateText').textContent = 'Modrinth ne répond pas. Réessaie plus tard.';
  }
}

/** `file` : un mod ; null : tous ceux qui ont une mise a jour. */
async function updateMods(file, button) {
  const id = modsFor;
  button.disabled = true;
  const label = button.textContent;
  button.textContent = 'Téléchargement…';
  try {
    const r = await api.updateMod(id, file);
    if (modsFor !== id) return;
    const parts = [];
    if (r.done.length) parts.push(`Mis à jour : ${r.done.join(', ')}`);
    for (const f of r.failed) parts.push(`Échec, ${f}`);
    modsMessage(parts.length ? `${parts.join('. ')}.` : '', !r.done.length && r.failed.length > 0);
    paintMods(r.view);
    checkModUpdates();
  } catch (ex) {
    button.disabled = false;
    button.textContent = label;
    modsMessage(clean(ex.message), true);
  }
}

/* ------------------------------------------ packs de textures et shaders */

const packWord = (kind) => (kind === 'shaders' ? 'shaders' : 'packs de textures');

async function openPacks(kind) {
  const id = modsFor;
  $('packsTitle').textContent = kind === 'shaders' ? 'Tes shaders' : 'Tes packs de textures';
  $('packsAdd').textContent = kind === 'shaders' ? 'Ajouter des shaders' : 'Ajouter des packs';
  $('packsResult').hidden = true;
  $('packsList').replaceChildren();
  $('packsHint').textContent = 'Lecture…';
  try {
    const v = await api.packsView(id, kind);
    if (modsFor === id) paintPacks(v);
  } catch (ex) {
    packsMessage(clean(ex.message), true);
  }
  loadPackSources(kind);
}

function packsMessage(text, error = false) {
  const box = $('packsResult');
  box.textContent = text;
  box.className = `mods-result${error ? ' error' : ''}`;
  box.hidden = !text;
}

function paintPacks(v) {
  if (!v || v.kind !== modsKind) return;
  $('modsNote').textContent = 'À activer en jeu';
  if (v.kind === 'shaders') {
    $('packsHint').textContent = v.iris
      ? 'Fichiers .zip ou dossiers. En jeu : Options, Réglages vidéo, puis Packs de shaders.'
      : 'Ce serveur n’a pas Iris. Les shaders ne s’afficheront pas en jeu.';
  } else {
    $('packsHint').textContent = 'Fichiers .zip ou dossiers. En jeu : Options, puis Packs de ressources.';
  }
  const list = $('packsList');
  list.replaceChildren();
  if (!v.packs.length) {
    list.append(Object.assign(document.createElement('li'), { className: 'mods-empty', textContent: `Aucun ${v.kind === 'shaders' ? 'shader' : 'pack de textures'} pour l’instant.` }));
  }
  for (const p of v.packs) {
    const li = modsItem({ name: p.name, version: p.folder ? 'dossier' : (p.size ? taille(p.size) : null), enabled: true });
    if (p.server) {
      li.append(Object.assign(document.createElement('span'), { className: 'mods-item-tag', textContent: 'Fourni par le serveur' }));
    } else {
      const remove = Object.assign(document.createElement('button'), { className: 'linklike', textContent: 'Retirer' });
      remove.onclick = async () => {
        remove.disabled = true;
        try {
          paintPacks(await api.removePack(modsFor, v.kind, p.file));
          packsMessage(`${p.name} est parti à la corbeille.`);
          loadPackSources(v.kind);
        } catch (ex) { remove.disabled = false; packsMessage(clean(ex.message), true); }
      };
      li.append(remove);
    }
    list.append(li);
  }
}

async function addPacks(files) {
  const id = modsFor;
  const kind = modsKind;
  $('packsAdd').disabled = true;
  try {
    const r = await api.addPacks(id, kind, files);
    if (modsFor !== id) return;
    paintPacks(r.view);
    const parts = [];
    if (r.added.length) parts.push(`Ajouté${r.added.length > 1 ? 's' : ''} : ${r.added.join(', ')}`);
    for (const x of r.refused) parts.push(`${x.name} refusé : ${x.reason}`);
    packsMessage(parts.length ? `${parts.join('. ')}.` : '', r.refused.length > 0 && !r.added.length);
    loadPackSources(kind);
  } catch (ex) {
    packsMessage(clean(ex.message), true);
  } finally {
    $('packsAdd').disabled = false;
  }
}

async function loadPackSources(kind) {
  const sel = $('packsSource');
  const keep = sel.dataset.kind === kind ? sel.value : '';
  sel.dataset.kind = kind;
  $('packsImportHint').textContent = 'Recherche des autres installations…';
  const recu = await api.packSources(modsFor, kind).catch(() => []);
  const list = Array.isArray(recu) ? recu : [];
  if (modsKind !== kind) return;
  sel.replaceChildren(new Option('Choisir une installation…', ''));
  for (const s of list) sel.append(new Option(`${s.label} (${s.count})`, s.key));
  sel.hidden = !list.length;
  sel.value = list.some((s) => s.key === keep) ? keep : '';
  $('packsImportHint').textContent = list.length
    ? `Copie depuis ce launcher, Minecraft, Modrinth, CurseForge ou Prism`
    : `Aucune autre installation avec des ${packWord(kind)} sur ce ${PC}.`;
  showPackSource();
}

async function showPackSource() {
  const key = $('packsSource').value;
  const kind = modsKind;
  const box = $('packsSourceList');
  box.replaceChildren();
  $('packsImportActions').hidden = true;
  if (!key) return;
  const list = await api.packSourceList(modsFor, kind, key).catch(() => []);
  if ($('packsSource').value !== key || modsKind !== kind) return;
  for (const p of list) {
    const li = document.createElement('li');
    li.className = 'mods-item pack-pick';
    const label = document.createElement('label');
    label.style.cssText = 'display:contents';
    const box2 = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !p.have, disabled: p.have });
    box2.value = p.file;
    const text = modsItem({ name: p.name, version: p.folder ? 'dossier' : (p.size ? taille(p.size) : null), enabled: true }).firstChild;
    label.append(box2, text);
    li.append(label);
    if (p.have) li.append(Object.assign(document.createElement('span'), { className: 'mods-item-tag', textContent: 'Déjà ici' }));
    box.append(li);
  }
  $('packsImportActions').hidden = !list.some((p) => !p.have);
}

async function importPacks() {
  const id = modsFor;
  const kind = modsKind;
  const files = [...$('packsSourceList').querySelectorAll('input:checked:not(:disabled)')].map((i) => i.value);
  if (!files.length) { packsMessage('Coche au moins un pack.', true); return; }
  $('packsImportGo').disabled = true;
  try {
    const r = await api.importPacks(id, kind, $('packsSource').value, files);
    if (modsFor !== id) return;
    paintPacks(r.view);
    const parts = [];
    if (r.added.length) parts.push(`Importé${r.added.length > 1 ? 's' : ''} : ${r.added.join(', ')}`);
    for (const x of r.refused) parts.push(`${x.name} refusé : ${x.reason}`);
    packsMessage(parts.length ? `${parts.join('. ')}.` : '', r.refused.length > 0 && !r.added.length);
    showPackSource();
  } catch (ex) {
    packsMessage(clean(ex.message), true);
  } finally {
    $('packsImportGo').disabled = false;
  }
}

/* ------------------------------------------------------------ quoi de neuf */

/** Une note du panneau : une ligne par changement, tirets retires. */
function noteLines(text) {
  return String(text || '').split(/\r?\n/).map((l) => l.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean);
}

function noteList(lines) {
  const ul = document.createElement('ul');
  ul.className = 'notes-list';
  for (const l of lines) ul.append(Object.assign(document.createElement('li'), { textContent: l }));
  return ul;
}

/** Notes du modpack que le joueur n'a pas encore installees, depliables sur la page du serveur. */
function renderPackNews() {
  const box = $('packNews');
  const i = selected;
  const pending = i && Number.isInteger(i.build) && Number.isInteger(i.installedBuild) && i.build > i.installedBuild
    ? (i.changes || []).filter((c) => c.build > i.installedBuild && c.build <= i.build)
    : [];
  box.hidden = !pending.length;
  if (!pending.length) return;
  box.open = false;
  const title = $('packNewsTitle');
  title.replaceChildren(`Mise à jour du modpack · version ${i.build}`);
  title.append(Object.assign(document.createElement('small'), { textContent: 'Voir les nouveautés' }));
  const list = $('packNewsList');
  list.replaceChildren();
  for (const c of pending) {
    if (pending.length > 1) list.append(Object.assign(document.createElement('h4'), { textContent: `Version ${c.build}` }));
    list.append(noteList(noteLines(c.note)));
  }
}

/**
 * Petite fenetre « Quoi de neuf ». Plusieurs a la suite (launcher, puis
 * modpack) passent l'une apres l'autre.
 */
const whatsNewQueue = [];
let whatsNewCurrent = null;

function showWhatsNew(title, sections, { launcher = false } = {}) {
  whatsNewQueue.push({ title, sections, launcher });
  if (!whatsNewCurrent && !guideEnCours()) nextWhatsNew();
}

function nextWhatsNew() {
  whatsNewCurrent = whatsNewQueue.shift() || null;
  if (!whatsNewCurrent) { $('whatsNew').hidden = true; return; }
  const body = $('whatsNewList');
  body.replaceChildren();
  for (const s of whatsNewCurrent.sections) {
    if (s.title) body.append(Object.assign(document.createElement('h3'), { textContent: s.title }));
    body.append(noteList(s.lines));
  }
  $('whatsNewTitle').textContent = whatsNewCurrent.title;
  $('whatsNew').hidden = false;
}

function closeWhatsNew() {
  if (whatsNewCurrent?.launcher) api.whatsNewSeen().catch(() => {});
  nextWhatsNew();
}

/**
 * Notes du modpack deja montrees, par serveur (numero de la derniere
 * publication annoncee) : chaque note ne s'affiche qu'une fois en fenetre.
 */
function notesVues() {
  try { return JSON.parse(localStorage.getItem('hub.notesVues') || '{}') || {}; } catch { return {}; }
}

function marquerVues(id, build) {
  const vues = notesVues();
  if ((vues[id] || 0) >= build) return;
  vues[id] = build;
  try { localStorage.setItem('hub.notesVues', JSON.stringify(vues)); } catch { /* stockage indisponible */ }
}

/**
 * Nouvelle publication du modpack d'un serveur deja installe : la petite
 * fenetre s'ouvre tout de suite, sans attendre le prochain lancement.
 */
function annoncerMajs() {
  if (!state?.loggedIn) return;
  const vues = notesVues();
  for (const i of state.instances || []) {
    if (!i.installed || !Number.isInteger(i.build) || !Number.isInteger(i.installedBuild) || i.build <= i.installedBuild) continue;
    const depuis = Math.max(i.installedBuild, vues[i.id] || 0);
    const notes = (i.changes || []).filter((c) => c.build > depuis && c.build <= i.build);
    if (!notes.length) continue;
    marquerVues(i.id, i.build);
    const many = notes.length > 1;
    const de = /^[aeiouyàâéèêîïôûh]/i.test(i.name) ? 'd’' : 'de ';
    notifier('majs', `Mise à jour ${de}${i.name}`, noteLines(notes.at(-1).note)[0] || 'Une nouvelle version est publiée.', { instance: i.id });
    showWhatsNew(`Mise à jour ${de}${i.name}`, [
      ...notes.map((n) => ({ title: many ? `Version ${n.build}` : '', lines: noteLines(n.note) })),
      { title: 'Installée au prochain lancement', lines: [] },
    ]);
  }
}

let launcherNotesShown = false;

function maybeLauncherNotes() {
  if (launcherNotesShown || !state.loggedIn || !state.whatsNew?.length) return;
  launcherNotesShown = true;
  const many = state.whatsNew.length > 1;
  showWhatsNew(
    `Nouveautés du launcher ${state.version}`,
    state.whatsNew.map((n) => ({ title: many ? `Version ${n.version}` : '', lines: n.items })),
    { launcher: true },
  );
}

function setupLogs() {
  $('logsClose').onclick = closeLogs;
  $('logs').onclick = (e) => { if (e.target === $('logs')) closeLogs(); };
  $('logsOnlyErrors').onchange = paintLog;
  $('logsReveal').onclick = () => api.revealLog(logsFor, logsKey).catch(() => {});
  $('logsCopy').onclick = async () => {
    // Par le processus principal : le presse-papiers du navigateur exige que la fenetre ait le focus.
    await api.copyReport(logsText).catch(() => {});
    $('logsCopy').textContent = 'Copié';
    setTimeout(() => { $('logsCopy').textContent = 'Copier'; }, 1600);
  };
  $('logsShare').onclick = askShare;
}

async function openLogs(key = 'jeu') {
  if (!selected) return;
  logsFor = selected.id;
  $('logsTitle').textContent = `Journal · ${selected.name}`;
  $('logsShareBox').hidden = true;
  $('logsView').replaceChildren();
  $('logs').hidden = false;
  logsList = await api.listLogs(logsFor).catch(() => []);
  logsKey = logsList.some((l) => l.key === key) ? key : logsList[0]?.key || 'jeu';
  renderLogTabs();
  await loadLog(true);
  clearInterval(logsTimer);
  logsTimer = setInterval(() => loadLog(false), 2000);
}

function closeLogs() {
  clearInterval(logsTimer);
  $('logs').hidden = true;
}

function renderLogTabs() {
  const tabs = $('logsTabs');
  tabs.replaceChildren();
  for (const l of logsList) {
    const b = document.createElement('button');
    b.textContent = l.label;
    b.setAttribute('aria-pressed', String(l.key === logsKey));
    b.onclick = () => { logsKey = l.key; $('logsShareBox').hidden = true; renderLogTabs(); loadLog(true); };
    tabs.append(b);
  }
  for (const id of ['logsReveal', 'logsCopy', 'logsShare']) $(id).disabled = !logsList.length;
}

async function loadLog(first) {
  const id = logsFor;
  const key = logsKey;
  if (!logsList.length) {
    logsText = '';
    $('logsInfo').textContent = '';
    const vide = document.createElement('span');
    vide.className = 'vide';
    vide.textContent = 'Aucun journal pour l’instant.';
    $('logsView').replaceChildren(vide);
    return;
  }
  let r;
  try { r = await api.readLog(id, key); } catch { return; }
  if (id !== logsFor || key !== logsKey || $('logs').hidden) return;
  if (!first && r.text === logsText) return;
  logsText = r.text;
  $('logsInfo').textContent = `${taille(r.size)}${r.truncated ? ' · fin du fichier' : ''}`;
  paintLog(first);
}

/** Une ligne par element, coloree selon sa gravite ; on reste en bas si on y etait. */
function paintLog(first) {
  const view = $('logsView');
  const auFond = first === true || view.scrollHeight - view.scrollTop - view.clientHeight < 40;
  const seulement = $('logsOnlyErrors').checked;
  const frag = document.createDocumentFragment();
  let ton = '';
  for (const line of logsText.split('\n')) {
    // Une ligne sans niveau (trace de pile) garde la couleur de celle qui la precede.
    const niveau = /\b(ERROR|FATAL|SEVERE)\b|\[erreur\]/.test(line) ? 'err' : /\bWARN(ING)?\b/.test(line) ? 'warn' : /^\[[\d:.]+\]/.test(line) ? '' : ton;
    ton = niveau;
    if (seulement && !niveau) continue;
    const el = document.createElement('span');
    if (niveau) el.className = niveau;
    el.textContent = `${line}\n`;
    frag.append(el);
  }
  view.replaceChildren(frag);
  if (auFond) view.scrollTop = view.scrollHeight;
}

/** Deux temps : le joueur sait ou part son journal avant de l'envoyer. */
function askShare() {
  const box = $('logsShareBox');
  const text = $('logsShareText');
  const actions = $('logsShareActions');
  const bouton = (label, cls, run) => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.onclick = run;
    return b;
  };
  box.hidden = false;
  text.className = '';
  text.textContent = 'Le journal reste en ligne 30 jours sur hubdurp.fr. Toute personne qui a le lien peut le lire. Les jetons de connexion et ton nom de session en sont retirés.';
  const envoyer = bouton('Envoyer', 'home-btn', async () => {
    envoyer.disabled = true;
    envoyer.textContent = 'Envoi…';
    try {
      const { url, id: lien } = await api.shareLog(logsFor, logsKey);
      text.replaceChildren('Lien copié et ouvert dans ton navigateur : ', Object.assign(document.createElement('strong'), { textContent: url }), '. Colle-le à l’équipe du serveur.');
      const retirer = bouton('Retirer le lien', 'linklike', async () => {
        retirer.disabled = true;
        try {
          await api.unshareLog(lien);
          text.className = '';
          text.textContent = 'Lien retiré. Le journal n’est plus en ligne.';
          actions.replaceChildren(bouton('Fermer', 'linklike', () => { box.hidden = true; }));
        } catch (ex) {
          retirer.disabled = false;
          text.className = 'error';
          text.textContent = clean(ex.message);
        }
      });
      actions.replaceChildren(
        bouton('Ouvrir', 'linklike', () => api.openExternal(url)),
        retirer,
        bouton('Fermer', 'linklike', () => { box.hidden = true; }),
      );
    } catch (ex) {
      text.className = 'error';
      text.textContent = clean(ex.message);
      envoyer.disabled = false;
      envoyer.textContent = 'Réessayer';
    }
  });
  actions.replaceChildren(bouton('Annuler', 'linklike', () => { box.hidden = true; }), envoyer);
}

/* ------------------------------------------------------------- diagnostic */

let lastReport = '';
const ORDRE = ['Réseau', 'Comptes', 'Système', 'Jeu'];

async function runDiagnostic() {
  const button = $('btnDiagRun');
  button.disabled = true;
  button.textContent = 'Vérification…';
  $('diagSummary').hidden = true;
  $('diagResults').replaceChildren();
  try {
    const { items, report } = await api.runDiagnostic();
    lastReport = report;
    renderDiagnostic(items);
    $('btnDiagCopy').hidden = false;
  } catch (ex) {
    $('diagSummary').hidden = false;
    $('diagSummary').textContent = `Le diagnostic n\u2019a pas pu s\u2019exécuter : ${clean(ex.message)}`;
  } finally {
    button.disabled = false;
    button.textContent = 'Relancer le diagnostic';
  }
}

function renderDiagnostic(items) {
  const ko = items.filter((i) => i.status === 'ko').length;
  const warn = items.filter((i) => i.status === 'warn').length;
  const summary = $('diagSummary');
  summary.hidden = false;
  summary.className = `diag-summary ${ko ? 'ko' : warn ? 'warn' : 'ok'}`;
  summary.textContent = ko
    ? `${ko} point${ko > 1 ? 's' : ''} en échec.`
    : warn ? `Rien de bloquant, ${warn} point${warn > 1 ? 's' : ''} à surveiller.` : 'Tout est en ordre.';

  const box = $('diagResults');
  box.replaceChildren();
  const sections = [...new Set([...ORDRE, ...items.map((i) => i.section)])];
  for (const section of sections) {
    const rows = items.filter((i) => i.section === section);
    if (!rows.length) continue;
    const group = document.createElement('div');
    group.className = 'diag-group';
    const h = document.createElement('h3');
    h.textContent = section;
    group.append(h);
    for (const r of rows) {
      const row = document.createElement('div');
      row.className = `diag-row ${r.status}`;
      const dot = document.createElement('span');
      dot.className = 'diag-dot';
      const label = document.createElement('strong');
      label.textContent = r.label;
      const detail = document.createElement('span');
      detail.className = 'diag-detail';
      detail.textContent = r.detail;
      row.append(dot, label, detail);
      group.append(row);
    }
    box.append(group);
  }
}

async function copyReport() {
  await api.copyReport(lastReport);
  const b = $('btnDiagCopy');
  b.textContent = 'Copié !';
  setTimeout(() => { b.textContent = 'Copier le rapport'; }, 1800);
}

// Les erreurs traversant IPC arrivent prefixees par Electron, puis par le
// nom de la classe d'erreur : « Error invoking remote method 'x': Error: ... ».
const clean = (message) => String(message)
  .replace(/^.*Error invoking remote method '[^']+': /, '')
  .replace(/^(\w*Error): /, '');


/* ---------------------------------------------- barre d'etat, tiroir, recherche */

let launcherUpdate = null;
const sessionLog = [];
let lastLogged = '';

function setupStructure() {
  $('heroBack').onclick = () => select('home');
  $('heroFav').onclick = () => { if (selected) { toggleFavorite(selected.id); renderHeroExtras(); } };
  $('heroAlert').onclick = () => {
    if (!selected) return;
    writePref(NOTIF_KEY, { ...notifPrefs(), serveurs: { ...notifPrefs().serveurs, [selected.id]: !alerteServeur(selected.id) } });
    renderHeroExtras();
  };
  $('libFiltre').onchange = (e) => { libFiltre = e.target.value; renderBiblio(); };
  $('libRefresh').onclick = async () => {
    const b = $('libRefresh');
    b.classList.add('spin');
    try { await recharger(); } finally { b.classList.remove('spin'); }
  };
  for (const b of $('libVue').querySelectorAll('button')) {
    b.onclick = () => {
      writePref(VUE_KEY, b.dataset.v);
      for (const x of $('libVue').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
      renderBiblio();
    };
  }
  $('libSearch').oninput = () => renderBiblio();
  $('libSort').value = sortMode();
  $('libSort').onchange = (e) => { writePref(SORT_KEY, e.target.value); renderRail(); refreshRailSelection(); renderBiblio(); };
  $('libVue').querySelector(`[data-v="${readPref(VUE_KEY, 'grille')}"]`)?.click();
  // Curseurs : la partie remplie suit la valeur.
  const remplir = (r) => r.style.setProperty('--pct', `${((r.value - (r.min || 0)) / ((r.max || 100) - (r.min || 0))) * 100}%`);
  document.addEventListener('input', (e) => { if (e.target.type === 'range') remplir(e.target); });
  new MutationObserver(() => { for (const r of document.querySelectorAll('input[type="range"]')) remplir(r); }).observe(document.body, { childList: true, subtree: true });
  $('favToggle').onclick = () => { writePref(FAV_OPEN_KEY, !readPref(FAV_OPEN_KEY, true)); renderRail(); refreshRailSelection(); };
  $('railEmpty').onclick = () => showDiscover();
  for (const b of $('discoverFilter').querySelectorAll('button')) {
    b.onclick = () => {
      discoverFilter = b.dataset.f;
      for (const x of $('discoverFilter').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
      renderDiscover();
    };
  }
  $('discoverSearch').oninput = () => renderDiscover();
  $('btnReplayOnb').onclick = () => { toggleSettings(false); openOnboarding(0); };
  $('btnReplayTour').onclick = () => { toggleSettings(false); startTour(); };
  addEventListener('resize', () => { if (!$('tour').hidden) placeTour(); });
  $('homeToolsSlot').append(...$('homeTools').childNodes);
  // Le corps de la page serveur vit et disparait avec sa banniere, ou qu'on la masque.
  const suivre = () => {
    $('heroBack').hidden = $('hero').hidden;
    $('serverTabs').hidden = $('hero').hidden;
    $('serverBody').hidden = $('hero').hidden || serverTab !== 'apercu';
    $('serverPane').hidden = $('hero').hidden || serverTab === 'apercu';
    if ($('hero').hidden && serverTab === 'mods') rendreMods();
  };
  new MutationObserver(suivre).observe($('hero'), { attributes: true, attributeFilter: ['hidden'] });
  suivre();
  for (const b of $('serverTabs').querySelectorAll('[data-stab]')) b.onclick = () => showServerTab(b.dataset.stab);
  document.addEventListener('click', (e) => { if (!e.target.closest('#profil')) fermerProfil(); });
  $('btnDrawer').onclick = () => ($('drawer').classList.contains('on') ? closeDrawer() : openDrawer());
  $('drawerClose').onclick = closeDrawer;
  $('btnSearch').onclick = () => togglePalette();
  $('palette').onclick = (e) => { if (e.target === $('palette')) closePalette(); };
  $('paletteInput').oninput = () => { paletteSel = 0; renderPalette(); };
  $('paletteInput').onkeydown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = paletteItems.length || 1;
      paletteSel = (paletteSel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      renderPalette(false);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runPalette(paletteSel);
    }
  };
  // La duree de jeu affichee en bas avance d'elle-meme.
  setInterval(() => { if (activity?.phase === 'playing') renderStatusBar(); }, 30000);
  renderStatusBar();
}

const nomDe = (id) => state?.instances?.find((i) => i.id === id)?.name || 'Le serveur';
const heure = () => new Date().toTimeString().slice(0, 5);

/** Un evenement par changement d'etat : installation, demarrage, partie, fin. */
function journaliser() {
  const key = activity ? `${activity.id}:${activity.phase}` : '';
  if (key === lastLogged) return;
  const before = lastLogged;
  lastLogged = key;
  let text = '';
  if (activity?.phase === 'install') text = `${nomDe(activity.id)} : ${activity.repair ? 'vérification complète' : activity.only ? 'installation' : 'préparation'}`;
  else if (activity?.phase === 'starting') text = `${nomDe(activity.id)} : démarrage de Minecraft`;
  else if (activity?.phase === 'playing') text = `${nomDe(activity.id)} : partie lancée`;
  else if (activity?.phase === 'done') text = `${nomDe(activity.id)} : ${activity.installed ? 'installation terminée' : 'fichiers vérifiés'}`;
  else if (before.endsWith(':playing')) text = `${nomDe(before.split(':')[0])} : partie terminée`;
  if (!text) return;
  $('annonce').textContent = text;
  sessionLog.unshift({ t: heure(), text });
  sessionLog.length = Math.min(sessionLog.length, 40);
  if ($('drawer').classList.contains('on')) renderDrawer();
}

function renderStatusBar() {
  const left = $('sbLeft');
  if (!left) return;
  const a = activity;
  let html;
  if (a?.phase === 'install') {
    const p = a.progress || {};
    const v = avancement({ index: 0, percent: 0, ...p });
    html = `<i class="sb-dot act"></i><b>${esc(nomDe(a.id))}</b><span>${enPause ? 'En pause' : esc(p.label || 'Préparation')}</span><span class="sb-bar"><i data-st="width:${v.pct}%"></i></span><b>${v.pct} %</b>${v.reste && !enPause ? `<span>${v.reste}</span>` : ''}`;
  } else if (a?.phase === 'starting') {
    html = `<i class="sb-dot act"></i>Démarrage de ${esc(nomDe(a.id))}`;
  } else if (a?.phase === 'playing') {
    html = `<i class="sb-dot live"></i>${esc(nomDe(a.id))} en cours, ${esc(depuis(a.since))}`;
  } else if (a?.phase === 'done') {
    html = `<i class="sb-dot"></i>${esc(nomDe(a.id))} : ${a.installed ? 'installation terminée' : 'fichiers vérifiés'}`;
  } else {
    html = '';
  }
  left.innerHTML = html;
  renderCadreActivite();

  const u = launcherUpdate;
  $('sbVersion').textContent = u?.state === 'downloading'
    ? `Launcher ${u.version} en téléchargement${u.percent ? `, ${u.percent} %` : ''}`
    : u?.state === 'ready' ? `Launcher ${u.version} prêt à installer` : state?.version ? `Launcher ${state.version}` : '';
  $('btnDrawer').classList.toggle('busy', a?.phase === 'install' || a?.phase === 'starting');
  if ($('drawer').classList.contains('on')) renderDrawer();
}

/**
 * Barre du bas : seulement pendant une activite, et pas sur la page qui la
 * montre deja en grand. Le reste du temps, la place revient a la page.
 */
function renderCadreActivite() {
  document.body.classList.toggle('au-repos', !activity || selected?.id === activity.id);
}

function openDrawer() {
  $('drawer').classList.add('on');
  $('btnDrawer').classList.add('on');
  $('btnDrawer').setAttribute('aria-expanded', 'true');
  renderDrawer();
  setTimeout(() => { if ($('drawer').classList.contains('on')) $('drawerClose').focus(); }, 60);
}

function closeDrawer() {
  if ($('drawer').contains(document.activeElement)) $('btnDrawer').focus();
  $('drawer').classList.remove('on');
  $('btnDrawer').classList.remove('on');
  $('btnDrawer').setAttribute('aria-expanded', 'false');
}

let drawerTab = 'apercu';
const debits = [];

function renderDrawer() {
  // Redessine a chaque mesure : une confirmation en attente ne doit pas s'effacer.
  if ($('dlCancel')?.dataset.arme === '1' && activity?.phase === 'install' && drawerTab === 'apercu') return;
  gardantFocus($('drawer'), dessinerTiroir);
}

function dessinerTiroir() {
  const a = activity;
  const p = a?.phase === 'install' ? a.progress || {} : null;
  const pct = p ? avancement({ index: 0, percent: 0, ...p }).pct
    : a?.phase === 'done' ? 100 : a?.phase === 'starting' ? 95 : 0;
  $('drawerSub').textContent = a ? nomDe(a.id) : 'Rien en cours';
  for (const b of $('drawerTabs').querySelectorAll('button')) {
    b.setAttribute('aria-current', String(b.dataset.t === drawerTab));
    b.onclick = () => { drawerTab = b.dataset.t; renderDrawer(); };
  }
  const body = $('drawerBody');
  if (drawerTab === 'fichiers') {
    const cur = p?.current || [];
    const fini = (p?.recent || []).slice().reverse();
    const ligne = (n, pc, ok) => `<li class="df-item"><div class="df-top"><span>${esc(n)}</span><b>${ok ? '✓' : `${pc} %`}</b></div><i class="df-bar"><i data-st="width:${ok ? 100 : pc}%"></i></i></li>`;
    body.innerHTML = cur.length || fini.length
      ? `<ol class="df-list">${cur.map((f) => ligne(f.name, f.size ? Math.floor((f.got / f.size) * 100) : 0, false)).join('')}${fini.map((n) => ligne(n, 100, true)).join('')}</ol>`
      : '<p class="drawer-vide">Aucun téléchargement en cours.</p>';
    return;
  }
  if (drawerTab === 'journal') {
    body.innerHTML = `<ol class="drawer-log">${sessionLog.length ? sessionLog.map((e) => `<li><time>${e.t}</time><span>${esc(e.text)}</span></li>`).join('') : '<li class="empty">Rien pour l’instant.</li>'}</ol>`;
    return;
  }
  if (drawerTab === 'sante') {
    const jeu = a?.phase === 'playing';
    const mesure = perf && a && perf.id === a.id;
    const ram = mesure ? perf.ram.at(-1) : null;
    const go = (b) => (b / 1024 ** 3).toFixed(1).replace('.', ',');
    const dernieres = consoleLignes.slice(-12);
    body.innerHTML = `
      <div class="drawer-health"><i class="sb-dot${jeu ? ' live' : ''}"></i><div><b>${jeu ? `${esc(nomDe(a.id))} en cours` : 'Aucune partie en cours'}</b><span>${jeu ? esc(depuis(a.since)) : ''}</span></div>${jeu ? '<button class="dc-btn" id="drawerStop">Arrêter</button>' : ''}</div>
      <div class="drawer-kpis"><div><span>Mémoire du jeu</span><b>${ram ? `${go(ram)}${perf.ramMax ? ` / ${go(perf.ramMax)}` : ''} Go` : '–'}</b></div><div><span>Processeur</span><b>${mesure && perf.cpu.length ? `${perf.cpu.at(-1)} %` : '–'}</b></div></div>
      <h3 class="drawer-title">Dernières lignes de la console</h3>
      <pre class="drawer-console">${dernieres.length ? dernieres.map((l) => `<span class="cl-${l.g}">${esc(l.t)}</span>`).join('\n') : 'Rien pour l’instant.'}</pre>`;
    $('drawerStop')?.addEventListener('click', () => { if (confirm('Forcer l’arrêt du jeu ? Rien ne sera enregistré.')) api.stopGame(); });
    return;
  }
  const r = 58;
  const tour = 2 * Math.PI * r;
  const label = a?.phase === 'playing' ? 'En jeu' : a ? `${pct} %` : 'Inactif';
  const sous = p?.label || (a?.phase === 'starting' ? 'Démarrage' : a?.phase === 'playing' ? depuis(a.since) : a?.phase === 'done' ? 'Terminé' : 'Rien en cours');
  const kpi = (k, v) => `<div><span>${k}</span><b>${esc(v)}</b></div>`;
  const max = Math.max(1, ...debits);
  const pts = debits.map((v, i) => `${((i / Math.max(1, debits.length - 1)) * 300).toFixed(1)} ${(78 - (v / max) * 70).toFixed(1)}`);
  body.innerHTML = `
    <div class="drawer-card">
      ${a?.phase === 'install' ? `<div class="drawer-acts"><button class="dc-btn" id="dlPause">${enPause ? 'Reprendre' : 'Mettre en pause'}</button><button class="dc-btn danger" id="dlCancel">Annuler</button></div>` : ''}
      <div class="drawer-ring"><svg viewBox="0 0 136 136" width="136" height="136"><circle cx="68" cy="68" r="${r}" class="track"/><circle cx="68" cy="68" r="${r}" class="fill" stroke-dasharray="${tour}" stroke-dashoffset="${tour - (tour * (a?.phase === 'playing' ? 100 : pct)) / 100}" transform="rotate(-90 68 68)"/></svg><div><b>${esc(label)}</b><span>${esc(sous)}</span></div></div>
    </div>
    <div class="drawer-kpis">${kpi('Vitesse', p?.speed > 20000 ? `${taille(p.speed)}/s` : '–')}${kpi('Étape', p ? `${p.index + 1} sur ${STEP_COUNT}` : '–')}${kpi('Fichiers', p?.files?.total > 1 ? `${nf(p.files.done)} / ${nf(p.files.total)}` : '–')}${kpi('Restant', p?.remaining ? duree(p.remaining) : a?.phase === 'done' ? 'Terminé' : '–')}</div>
    <div class="drawer-card debit"><div class="debit-head"><b>Débit</b><span>En direct</span></div>
      <svg class="spark ram" viewBox="0 0 300 80" preserveAspectRatio="none">${pts.length > 1 ? `<path class="area" d="M${pts.join(' L')} L300 80 L0 80Z"/><path class="line" d="M${pts.join(' L')}"/>` : ''}</svg></div>`;
  $('dlPause')?.addEventListener('click', basculerPause);
  $('dlCancel')?.addEventListener('click', (e) => annulerInstall(e.currentTarget));
}

let enPause = false;

/* Recherche rapide : pages, serveurs et actions, filtres sans tenir compte des accents. */
let paletteItems = [];
let paletteSel = 0;
const sansAccent = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const esc = (t) => String(t).replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));

function paletteSource() {
  const items = [];
  const ici = selected;
  if (ici) {
    items.push({ g: 'Actions', t: `Jouer à ${ici.name}`, d: ici.name, k: 'jouer lancer', run: () => !$('btnPlay').disabled && jouer() });
    items.push({ g: 'Actions', t: 'Mods', d: ici.name, k: 'mods optionnels', run: () => openMods('mods') });
    items.push({ g: 'Actions', t: 'Packs de textures', d: ici.name, k: 'textures resource packs', run: () => openMods('textures') });
    items.push({ g: 'Actions', t: 'Shaders', d: ici.name, k: 'shaders iris', run: () => openMods('shaders') });
    items.push({ g: 'Actions', t: 'Journal du jeu', d: ici.name, k: 'log console erreur', run: () => openLogs('jeu') });
    items.push({ g: 'Actions', t: 'Dossier du jeu', d: ici.name, k: 'dossier fichiers', run: () => api.openGameDir(ici.id) });
    items.push({ g: 'Actions', t: 'Captures d’écran', d: ici.name, k: 'screenshots images', run: () => api.openGameDir(ici.id, 'screenshots') });
    if (!activity) items.push({ g: 'Actions', t: 'Vérifier et réparer', d: ici.name, k: 'reparer verifier', run: () => play({ repair: true }) });
  }
  for (const i of [...state.instances].sort((a, b) => enBiblio(b.id) - enBiblio(a.id))) items.push({ g: 'Serveurs', t: i.name, d: enBiblio(i.id) ? (i.tagline || `Minecraft ${i.minecraft}`) : 'Dans la Découverte', k: 'serveur', img: i.logo, run: () => select(i.id) });
  items.push(
    { g: 'Pages', t: 'Bibliothèque', d: 'Tes serveurs', k: 'accueil home jeux', run: () => select('home') },
    { g: 'Pages', t: 'Découverte', d: 'Tous les serveurs', k: 'boutique catalogue ajouter', run: () => showDiscover() },
    { g: 'Pages', t: 'Amis', d: 'Amis, groupes, messages', k: 'amis groupes messages chat', run: () => showFriends() },
    { g: 'Pages', t: 'Compte', d: 'Profil, connexions', k: 'compte profil avatar bio badge', run: () => showAccount() },
    { g: 'Pages', t: 'Actualités', d: 'Tous les serveurs et le HUB', k: 'news annonces', run: () => showFeed() },
    { g: 'Pages', t: 'Paramètres', d: 'Launcher', k: 'parametres reglages options', run: () => toggleSettings(true, 'launcher') },
    { g: 'Réglages', t: 'Apparence', d: 'Thèmes, couleurs, dégradé', k: 'theme couleur clair sombre', run: () => toggleSettings(true, 'apparence') },
    { g: 'Réglages', t: document.documentElement.classList.contains('theme-clair') ? 'Thème sombre' : 'Thème clair', d: 'Apparence', k: 'theme clair sombre', run: () => hubTheme.mode(document.documentElement.classList.contains('theme-clair') ? 'sombre' : 'clair') },
    { g: 'Réglages', t: 'Visite guidée', d: 'Accueil guidé', k: 'tutoriel aide accueil', run: () => startTour() },
    { g: 'Réglages', t: 'Comptes', d: 'HUB et Minecraft', k: 'compte microsoft deconnexion', run: () => toggleSettings(true, 'comptes') },
    { g: 'Réglages', t: 'Mémoire allouée', d: 'Jeu', k: 'ram memoire jeu', run: () => pointTo('jeu', $('ram')) },
    { g: 'Réglages', t: 'Launcher', d: 'Version, statut Discord, données', k: 'mise a jour discord', run: () => toggleSettings(true, 'launcher') },
    { g: 'Réglages', t: 'Diagnostic', d: 'Connexion, disque, Java, comptes', k: 'probleme aide diagnostic', run: () => { toggleSettings(true, 'diagnostic'); runDiagnostic(); } },
    { g: 'Réglages', t: 'Journal du launcher', d: 'Diagnostic', k: 'log', run: () => openLogs('launcher') },
    { g: 'Liens', t: 'Discord du HUB', d: 'Aide et annonces', k: 'discord', run: () => api.openExternal(state.hubDiscord) },
    { g: 'Liens', t: 'Site du HUB', d: 'hubdurp.fr', k: 'site web', run: () => api.openExternal(state.hubSite) },
  );
  return items;
}

function togglePalette() { if ($('palette').hidden) openPalette(); else closePalette(); }

function openPalette() {
  closeInstanceMenu();
  $('palette').hidden = false;
  $('paletteInput').value = '';
  paletteSel = 0;
  renderPalette();
  $('paletteInput').focus();
}

function closePalette() { $('palette').hidden = true; }

function renderPalette(refilter = true) {
  if (refilter) {
    const q = sansAccent($('paletteInput').value.trim());
    paletteItems = paletteSource().filter((i) => !q || sansAccent(`${i.t} ${i.d} ${i.k}`).includes(q)).slice(0, 40);
  }
  const list = $('paletteList');
  if (!paletteItems.length) { list.innerHTML = '<p class="palette-empty">Aucun résultat.</p>'; return; }
  let groupe = '';
  list.innerHTML = paletteItems.map((it, i) => {
    const head = it.g !== groupe ? `<h6>${(groupe = it.g)}</h6>` : '';
    const ic = it.img ? `<img src="${esc(it.img)}" alt="" />` : '<i></i>';
    return `${head}<button class="palette-it${i === paletteSel ? ' sel' : ''}" data-i="${i}" role="option" aria-selected="${i === paletteSel}"><span class="ic">${ic}</span><span class="tx"><b>${esc(it.t)}</b><small>${esc(it.d)}</small></span>${i === paletteSel ? '<kbd>Entrée</kbd>' : ''}</button>`;
  }).join('');
  for (const b of list.querySelectorAll('.palette-it')) {
    b.onclick = () => runPalette(Number(b.dataset.i));
    b.onmousemove = () => { if (paletteSel !== Number(b.dataset.i)) { paletteSel = Number(b.dataset.i); renderPalette(false); } };
  }
  list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

function runPalette(i) {
  const it = paletteItems[i];
  if (!it) return;
  closePalette();
  it.run();
}


/* ----------------------------------------------- bibliotheque et page serveur */

/** « 42 en ligne », ou rien tant que le serveur n'a pas repondu. */
function enLigne(instance) {
  if (instance.server?.host) {
    const c = counts.get(instance.id);
    return c ? `${nf(c.online)} en ligne` : '';
  }
  return playing.has(instance.id) ? `${nf(playing.get(instance.id))} en ligne` : '';
}

function etatCarte(instance) {
  // Le bouton de la carte dit deja quoi faire : ici, ce qu'il ne dit pas.
  const genre = instance.tagline || `Minecraft ${instance.minecraft}`;
  if (bloquee(instance)) return sansCompteMinecraft() ? genre : 'Compte à reconnecter';
  if (activity?.id === instance.id && activity.phase === 'playing') return 'En jeu';
  if (activity?.id === instance.id && activity.phase !== 'done') return 'En préparation';
  return (instance.installed && tempsDeJeu(instance.playtime)) || genre;
}

/** Notes de version du modpack, les plus recentes d'abord ; celles a installer sont marquees. */
function renderServerNotes() {
  const box = $('serverNotes');
  box.replaceChildren();
  if (!selected) return;
  const notes = (selected.changes || []).filter((c) => c.note);
  const head = document.createElement('h2');
  head.className = 'bloc-titre';
  head.textContent = notes.length ? 'Quoi de neuf' : 'Le serveur';
  box.append(head);
  if (!notes.length) {
    const p = document.createElement('p');
    p.className = 'panel-text';
    p.textContent = selected.description || selected.tagline || `Minecraft ${selected.minecraft}`;
    box.append(p);
    return;
  }
  for (const n of notes.slice(0, 4)) {
    const bloc = document.createElement('div');
    bloc.className = 'note';
    const t = document.createElement('h3');
    t.textContent = `Version ${n.build}`;
    if (Number.isInteger(selected.installedBuild) && n.build > selected.installedBuild) {
      const tag = document.createElement('span');
      tag.className = 'pill warn';
      tag.textContent = 'À installer';
      t.append(tag);
    }
    const meta = document.createElement('small');
    meta.textContent = n.at ? `Publiée ${quand(n.at)}` : '';
    bloc.append(t, meta, noteList(noteLines(n.note)));
    box.append(bloc);
  }
}

let repairArmed = false;

/** Colonne de droite : ta progression, la memoire, et les actions du serveur en un clic. */
function renderServerSide() {
  const box = $('serverSide');
  if (!box || !selected) return;
  const here = activity?.id === selected.id ? activity.phase : null;
  const busy = here === 'install' || here === 'starting';
  const elsewhere = activity && activity.id !== selected.id && activity.phase !== 'done';
  const stat = (k, v) => `<div class="stat"><span>${k}</span><b>${esc(v)}</b></div>`;
  const jour = selected.lastPlayed ? quand(selected.lastPlayed) : 'Jamais';
  const action = (id, label, svg, off = false) => `<button class="qa" data-qa="${id}"${off ? ' disabled' : ''}>${svg}<span>${label}</span></button>`;
  const ic = (d) => `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const I = {
    mods: ic('<path d="M21 8l-9-5-9 5 9 5zM3 8v8l9 5 9-5V8M12 13v8"/>'),
    tex: ic('<rect x="3" y="3" width="18" height="18" rx="1"/><circle cx="9" cy="9" r="2"/><path d="M21 15l-5-5L5 21"/>'),
    sh: ic('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2"/>'),
    log: ic('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/>'),
    dir: ic('<path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>'),
    shot: ic('<rect x="3" y="5" width="18" height="15" rx="2"/><circle cx="12" cy="12.5" r="3.5"/><path d="M8 5l1.5-2h5L16 5"/>'),
    key: ic('<rect x="2" y="6" width="20" height="12" rx="1"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>'),
    fix: ic('<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>'),
  };
  const ram = Number($('ram').value) || state.ram?.max || 0;
  const c = selected.server?.host ? counts.get(selected.id) : null;
  const depannage = box.querySelector('details')?.open || repairArmed;
  const fige = busy || here === 'playing' || Boolean(elsewhere);
  gardantFocus(box, () => {
    box.innerHTML = `
    <section class="bloc"><h2 class="bloc-titre">Personnaliser</h2><div class="qa-list">
      ${action('mods', 'Mods', I.mods, busy)}${action('textures', 'Packs de textures', I.tex, busy)}${action('shaders', 'Shaders', I.sh, busy)}${action('shots', 'Captures d’écran', I.shot)}
    </div></section>
    <section class="bloc"><h2 class="bloc-titre">Tes parties</h2><div class="stats">
      ${stat('Temps de jeu', tempsDeJeu(selected.playtime).replace(' de jeu', '') || '0 min')}${stat('Dernière partie', jour)}${stat('Parties', String(selected.stats?.sessions || 0))}${stat('Plus longue', tempsDeJeu(selected.stats?.record || 0).replace(' de jeu', '') || '0 min')}
    </div></section>
    <section class="bloc"><details${depannage ? ' open' : ''}><summary class="bloc-titre">Fichiers et dépannage</summary>
      <div class="qa-list">
        ${action('repair', repairArmed ? 'Confirmer la réparation' : 'Vérifier et réparer', I.fix, fige)}${action('logs', 'Journal du jeu', I.log)}${action('dir', 'Dossier du jeu', I.dir)}${action('import', 'Importer mes touches', I.key, fige)}
        ${action('ram', `Mémoire : ${ram} Go sur ${state.totalRamGb || '?'}`, ic('<rect x="3" y="7" width="18" height="10" rx="1.5"/><path d="M7 7v10M11 7v10M15 7v10"/>'))}
        ${enBiblio(selected.id) ? action('unlib', 'Retirer de la bibliothèque', ic('<path d="M5 12h14"/>'), busy || here === 'playing') : action('lib', 'Ajouter à la bibliothèque', ic('<path d="M12 5v14M5 12h14"/>'))}
      </div>
      <div class="stats">${stat('Minecraft', selected.minecraft)}${stat('Modpack', selected.build ? `Version ${selected.build}` : 'Aucun')}${c ? stat('Places', `${nf(c.online)} sur ${nf(c.max)}`) : ''}${Number.isFinite(c?.latency) ? stat('Ping', `${c.latency} ms`) : ''}</div>
    </details></section>`;
  });
  for (const b of box.querySelectorAll('[data-qa]')) b.onclick = (e) => { e.stopPropagation(); actionRapide(b.dataset.qa); };
}

function actionRapide(k) {
  if (!selected) return;
  if (k !== 'repair') repairArmed = false;
  if (k === 'mods' || k === 'textures' || k === 'shaders') openMods(k);
  else if (k === 'logs') openLogs('jeu');
  else if (k === 'dir') api.openGameDir(selected.id);
  else if (k === 'shots') api.openGameDir(selected.id, 'screenshots');
  else if (k === 'ram') pointTo('jeu', $('ram'));
  else if (k === 'import') { openInstanceMenu(); openImport(); }
  else if (k === 'lib') { ajouterBiblio(selected.id); renderServerSide(); }
  else if (k === 'unlib') { retirerBiblio(selected.id); renderServerSide(); }
  else if (k === 'repair') {
    // Deux temps : la reparation relit tout le serveur, un clic perdu ne la lance pas.
    if (!repairArmed) { repairArmed = true; renderServerSide(); setTimeout(() => { if (repairArmed) { repairArmed = false; renderServerSide(); } }, 5000); return; }
    repairArmed = false;
    play({ repair: true });
  }
}


/* ------------------------------------------------------------ bibliotheque */

/**
 * La bibliotheque : les serveurs que le joueur a ajoutes depuis la Decouverte
 * (ou deja installes, joues, mis en favori avant son arrivee). Gardee sur ce PC.
 */
const LIB_KEY = 'hub.bibliotheque';
const FAV_OPEN_KEY = 'hub.favorisOuverts';

function bibliotheque() {
  const ids = readPref(LIB_KEY, null);
  if (Array.isArray(ids)) return ids;
  // Premiere ouverture : on reprend ce que le joueur utilisait deja. Pas avant
  // d'avoir la vraie liste, sinon la bibliotheque naitrait vide pour toujours.
  if (!state?.instances?.length || state.instancesSource === 'pending') return [];
  const depart = state.instances.filter((i) => i.installed || i.lastPlayed || favorites().includes(i.id)).map((i) => i.id);
  writePref(LIB_KEY, depart);
  return depart;
}

const enBiblio = (id) => bibliotheque().includes(id);

function ajouterBiblio(id) {
  if (enBiblio(id)) return;
  writePref(LIB_KEY, [...bibliotheque(), id]);
  renderRail();
  refreshRailSelection();
}

function retirerBiblio(id) {
  writePref(LIB_KEY, bibliotheque().filter((x) => x !== id));
  writePref(FAV_KEY, favorites().filter((x) => x !== id));
  renderRail();
  refreshRailSelection();
}

/* ------------------------------------------------------------- decouverte */

let discoverFilter = 'tous';

function showDiscover() {
  selected = null;
  clearTimeout(statusTimer);
  // Amis et Compte se superposaient a la Decouverte quand on changeait vite de page.
  closeFriends();
  closeAccount();
  closeSettingsView();
  closeInstanceMenu();
  hideGuide();
  closeFeed();
  document.body.classList.remove('vue-serveur');
  document.body.classList.add('vue-decouverte');
  $('home').hidden = true;
  $('hero').hidden = true;
  $('news').hidden = true;
  $('crash').hidden = true;
  $('discover').hidden = false;
  refreshRailSelection();
  renderTabs('servers');
  renderDiscover();
  animateIn($('discover'));
}

function closeDiscover() {
  $('discover').hidden = true;
  document.body.classList.remove('vue-decouverte');
  closeFriends();
  closeAccount();
}

let amisMonte = false;

function showFriends() {
  closeDiscover();
  showDiscover();
  $('discover').hidden = true;
  document.body.classList.remove('vue-decouverte');
  document.body.classList.add('vue-amis');
  if (!amisMonte && window.hubAmis) { window.hubAmis.mount($('friendsView')); amisMonte = true; }
  $('friendsView').hidden = false;
  window.hubAmis?.open();
  renderTabs('friends');
  animateIn($('friendsView'));
}

function closeFriends() {
  if (!document.body.classList.contains('vue-amis')) return;
  document.body.classList.remove('vue-amis');
  $('friendsView').hidden = true;
  window.hubAmis?.close();
}

function boutonBiblio(instance, grand = false, court = false) {
  const b = document.createElement('button');
  const dedans = enBiblio(instance.id);
  b.className = `dc-btn${dedans ? '' : ' primary'}${grand ? ' big' : ''}`;
  b.dataset.a = 'biblio';
  b.textContent = court ? (dedans ? 'Ouvrir' : 'Ajouter') : dedans ? 'Dans ta bibliothèque · Ouvrir' : 'Ajouter à la bibliothèque';
  if (court) b.setAttribute('aria-label', `${b.textContent} : ${instance.name}`);
  b.onclick = (e) => {
    e.stopPropagation();
    if (dedans) { select(instance.id); return; }
    ajouterBiblio(instance.id);
    gardantFocus($('discover'), renderDiscover);
  };
  return b;
}

/** Images d'un serveur : son fond du launcher, puis celles de sa fiche du site. */
function imagesDe(i) {
  return [...new Set([i.background, ...(i.site?.gallery || [])].filter(Boolean))].slice(0, 10);
}

/**
 * Fait defiler des images dans `box` : fleches, points, et rotation automatique
 * (au survol seulement si `survol`). Les images se chargent a mesure, jamais toutes
 * d'un coup. Un nouveau rendu de `box` arrete l'ancienne rotation.
 */
function defileur(box, images, { auto = 0, survol = false } = {}) {
  const jeton = {};
  box._defileur = jeton;
  if (images.length < 2) return;
  let n = 0;
  let minuterie = null;
  const piste = document.createElement('div');
  piste.className = 'df-piste';
  const vues = images.map((src, k) => {
    const im = document.createElement('img');
    im.className = 'df-img';
    im.alt = '';
    im.decoding = 'async';
    if (k === 0) im.src = src; else im.dataset.src = src;
    piste.append(im);
    return im;
  });
  const points = document.createElement('div');
  points.className = 'df-points';
  const dots = images.map((_, k) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-label', `Image ${k + 1} sur ${images.length}`);
    b.onclick = (e) => { e.stopPropagation(); aller(k); };
    points.append(b);
    return b;
  });
  const fleche = (sens, label, d) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `df-fl ${sens}`;
    b.setAttribute('aria-label', label);
    b.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
    return b;
  };
  const prec = fleche('g', 'Image précédente', 'M15 18l-6-6 6-6');
  const suiv = fleche('d', 'Image suivante', 'M9 18l6-6-6-6');
  prec.onclick = (e) => { e.stopPropagation(); aller(n - 1); relancer(); };
  suiv.onclick = (e) => { e.stopPropagation(); aller(n + 1); relancer(); };
  const charger = (k) => { const im = vues[k]; if (im?.dataset.src) { im.src = im.dataset.src; delete im.dataset.src; } };
  function aller(k) {
    n = (k + images.length) % images.length;
    charger(n);
    charger((n + 1) % images.length);
    vues.forEach((im, j) => im.classList.toggle('on', j === n));
    dots.forEach((d, j) => d.classList.toggle('on', j === n));
  }
  const tourner = () => {
    if (box._defileur !== jeton || !box.isConnected) { clearInterval(minuterie); return; }
    if (box.offsetParent !== null) aller(n + 1);
  };
  function relancer() {
    if (!auto || (survol && !box.matches(':hover'))) return;
    clearInterval(minuterie);
    minuterie = setInterval(tourner, auto);
  }
  vues[0].classList.add('on');
  dots[0].classList.add('on');
  box.prepend(piste);
  box.append(prec, suiv, points);
  box.classList.add('df');
  if (!auto) return;
  if (survol) {
    box.addEventListener('mouseenter', () => { charger(1); relancer(); });
    box.addEventListener('mouseleave', () => clearInterval(minuterie));
  } else {
    charger(1);
    minuterie = setInterval(tourner, auto);
  }
}

function renderDiscover() {
  const q = sansAccent($('discoverSearch').value.trim());
  const tous = state.instances
    .filter((i) => !q || sansAccent(`${i.name} ${i.tagline || ''} ${i.summary || ''} ${i.description || ''}`).includes(q))
    .filter((i) => discoverFilter === 'tous' || (discoverFilter === 'biblio') === enBiblio(i.id));

  // En vitrine : le premier serveur pas encore ajoute, a defaut le premier de la liste du HUB.
  const vitrine = state.instances.find((i) => !enBiblio(i.id)) || state.instances[0];
  const hero = $('discoverHero');
  hero.replaceChildren();
  hero.classList.remove('df');
  hero._defileur = null;
  hero.hidden = !vitrine || Boolean(q) || discoverFilter !== 'tous';
  if (!hero.hidden) {
    const [from, to] = vitrine.gradient || ['#1b2a4a', '#0d1420'];
    hero.style.setProperty('--banner', vitrine.background ? `url("${vitrine.background}")` : `linear-gradient(160deg, ${from}, ${to})`);
    // Vitrine : tout est cale en bas du cadre. Etiquettes, titre,
    // resume s'il y en a un, puis les boutons. Sans resume, le titre touche les boutons.
    const body = document.createElement('div');
    body.className = 'dh-body';
    const pills = document.createElement('div');
    pills.className = 'dh-pills';
    const marque = document.createElement('span');
    marque.className = 'pill dh-marque';
    if (vitrine.logo) { const m = document.createElement('img'); m.src = vitrine.logo; m.alt = ''; marque.append(m); }
    // Le logo du serveur porte son genre ; le nom est deja le titre juste dessous.
    marque.append(document.createTextNode(vitrine.tagline || 'Serveur'));
    pills.append(marque);
    for (const t of [`Minecraft ${vitrine.minecraft}`]) {
      const p = document.createElement('span');
      p.className = 'pill';
      p.textContent = t;
      pills.append(p);
    }
    const h = document.createElement('h2');
    h.textContent = vitrine.name;
    body.append(pills, h);
    const resume = vitrine.description || vitrine.summary;
    if (resume) { const d = document.createElement('p'); d.textContent = resume; body.append(d); }
    const acts = document.createElement('div');
    acts.className = 'dh-acts';
    const voir = document.createElement('button');
    voir.className = 'dc-btn';
    voir.textContent = 'Voir la page';
    voir.onclick = () => select(vitrine.id);
    acts.append(boutonBiblio(vitrine, true), voir);
    if (vitrine.site?.url) {
      const site = document.createElement('button');
      site.className = 'dc-btn';
      site.textContent = 'Voir sur le site';
      site.onclick = () => api.openExternal(vitrine.site.url);
      acts.append(site);
    }
    const prix = document.createElement('span');
    prix.className = 'dh-prix';
    prix.textContent = vitrine.private ? 'Accès réservé' : '';
    if (prix.textContent) acts.append(prix);
    const fav = document.createElement('button');
    const estFav = favorites().includes(vitrine.id);
    fav.className = `dh-ico${estFav ? ' on' : ''}`;
    fav.title = estFav ? 'Retirer des favoris' : 'Ajouter aux favoris';
    fav.setAttribute('aria-label', fav.title);
    fav.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.2l-5.7 3.1 1.2-6.4-4.7-4.4 6.4-.8z"/></svg>';
    fav.onclick = () => { toggleFavorite(vitrine.id); renderDiscover(); };
    acts.append(fav);
    const live = enLigne(vitrine);
    if (live) { const l = document.createElement('span'); l.className = 'live dh-live'; l.textContent = live; acts.append(l); }
    body.append(acts);
    hero.append(body);
    defileur(hero, imagesDe(vitrine), { auto: 6000 });
  }

  $('discoverTitle').textContent = q ? `Résultats pour « ${$('discoverSearch').value.trim()} »`
    : discoverFilter === 'nouveaux' ? 'Pas encore dans ta bibliothèque'
      : discoverFilter === 'biblio' ? 'Déjà dans ta bibliothèque' : 'Tous les serveurs';
  $('discoverCount').textContent = tous.length ? `${tous.length} serveur${tous.length > 1 ? 's' : ''}` : '';
  const grid = $('discoverGrid');
  grid.replaceChildren();
  if (!tous.length) {
    const vide = document.createElement('p');
    vide.className = 'dc-empty';
    vide.textContent = state.instances.length ? 'Aucun serveur trouvé' : 'Aucun serveur pour l’instant';
    grid.append(vide);
    return;
  }
  for (const i of tous) {
    const card = document.createElement('article');
    card.className = 'dcard';
    card.dataset.id = i.id;
    card.onclick = () => select(i.id);
    const [from, to] = i.gradient || ['#1b2a4a', '#0d1420'];
    const img = document.createElement('div');
    img.className = 'dc-img';
    habiller(img, i, '--card');
    if (i.tagline) { const t = document.createElement('span'); t.className = 'dc-genre'; t.textContent = i.tagline; img.append(t); }
    const live = enLigne(i);
    if (live) { const t = document.createElement('span'); t.className = 'live dc-live'; t.textContent = live; img.append(t); }
    defileur(img, imagesDe(i), { auto: 2600, survol: true });
    const body = document.createElement('div');
    body.className = 'dc-body';
    const id = document.createElement('div');
    id.className = 'dc-id';
    if (i.logo) { const m = document.createElement('img'); m.src = i.logo; m.alt = ''; id.append(m); }
    const nom = document.createElement('div');
    const t = document.createElement('small');
    t.textContent = `Minecraft ${i.minecraft}`;
    const n = document.createElement('h3');
    const lien = document.createElement('button');
    lien.className = 'carte-lien';
    lien.textContent = i.name;
    n.append(lien);
    nom.append(n, t);
    id.append(nom);
    body.append(id);
    const resume = i.summary || i.description;
    if (resume) { const d = document.createElement('p'); d.textContent = resume; body.append(d); }
    const pied = document.createElement('div');
    pied.className = 'dc-foot';
    const etat = document.createElement('span');
    etat.className = enBiblio(i.id) ? 'dc-etat on' : 'dc-etat';
    etat.textContent = enBiblio(i.id) ? 'Dans ta bibliothèque' : i.private ? 'Accès réservé' : '';
    pied.append(etat, boutonBiblio(i, false, true));
    body.append(pied);
    card.append(img, body);
    grid.append(card);
  }
}

/* --------------------------------------------------------------- apparence */

/** Choix de la taille du texte, partage entre l'accueil guide et les parametres. */
const segTexte = () => {
  const v = Number(hubTheme.get().texte) || 100;
  return `<div class="seg" role="group" aria-label="Taille du texte">${[[100, 'Normal'], [115, 'Grand'], [130, 'Très grand']].map(([k, l]) => `<button data-texte="${k}" aria-pressed="${k === v}">${l}</button>`).join('')}</div>`;
};
function brancherTexte(boite, redessiner) {
  for (const b of boite.querySelectorAll('[data-texte]')) {
    b.onclick = () => { hubTheme.set({ texte: Number(b.dataset.texte) }); redessiner(); document.querySelector(`#${boite.id} [data-texte="${b.dataset.texte}"]`)?.focus(); };
  }
}

function renderAppearance() {
  const box = $('appearance');
  if (!box) return;
  const T = window.hubTheme;
  const prefs = T.get();
  const cur = T.current();
  const seg = (name, value, opts) => `<div class="seg" data-seg="${name}">${opts.map(([v, l]) => `<button data-v="${v}" aria-pressed="${String(v) === String(value)}">${l}</button>`).join('')}</div>`;
  const mode = { clair: 'clair', systeme: 'systeme' }[T.modeActuel()] || 'defaut';
  const carte = (p) => `<button class="theme-card${prefs.preset === p.id ? ' on' : ''}" data-preset="${p.id}" aria-pressed="${prefs.preset === p.id}" data-st="--tb:${p.base};--ts:${p.surface};--ta:${p.accent};--tg:${p.gStart}">
      <span class="tc-pv"><i class="tc-side"></i><span class="tc-main"><em class="tc-acc"></em><em></em><em></em></span></span><b>${esc(p.name)}</b></button>`;
  const perso = prefs.custom ? { id: 'perso', name: 'Personnalisé', ...prefs.custom } : null;
  const couleur = (k, label) => `<label class="color-row"><span>${label}</span><input type="color" data-k="${k}" value="${cur[k]}" /></label>`;
  const curseur = (k, label, min, max, unit) => `<label class="range-row"><span>${label}<output id="th-${k}">${cur[k]}${unit}</output></span><input type="range" aria-label="${label}" data-k="${k}" data-unit="${unit}" min="${min}" max="${max}" value="${cur[k]}" /></label>`;
  box.innerHTML = `
    <div class="settings-card"><div><strong>Mode</strong></div>${seg('mode', mode, [['defaut', 'Sombre'], ['clair', 'Clair'], ['systeme', WINDOWS ? 'Comme Windows' : 'Comme le système']])}</div>
    <div class="settings-card"><div><strong>Taille du texte</strong></div>${segTexte()}</div>
    <h3 class="settings-subtitle">Thèmes</h3>
    <div class="theme-grid">${[...T.PRESETS, ...(perso ? [perso] : [])].map(carte).join('')}</div>
    <h3 class="settings-subtitle">Couleurs</h3>
    <div class="settings-card column studio">
      <div class="studio-colors">${couleur('base', 'Fond')}${couleur('surface', 'Cartes')}${couleur('accent', 'Accent')}</div>
      <div class="studio-line"><span>Dégradé</span>${seg('gradient', cur.gradient, [['none', 'Aucun'], ['linear', 'Linéaire'], ['radial', 'Halo'], ['aurora', 'Aurore']])}</div>
      <div class="studio-colors">${couleur('gStart', 'Couleur A')}${couleur('gEnd', 'Couleur B')}</div>
      ${curseur('angle', 'Angle', 0, 360, '°')}${curseur('strength', 'Intensité', 0, 100, ' %')}
      <div class="studio-line"><span>Surfaces</span>${seg('surfaceStyle', cur.surfaceStyle, [['solid', 'Pleines'], ['tinted', 'Teintées'], ['glass', 'Verre']])}</div>
    </div>
    <h3 class="settings-subtitle">Interface</h3>
    <div class="settings-card"><div><strong>Barre latérale réduite</strong></div><label class="switch"><input type="checkbox" data-pref="compact" ${prefs.compact ? 'checked' : ''} /><span></span></label></div>
    <div class="settings-card"><div><strong>Animations réduites</strong></div><label class="switch"><input type="checkbox" data-pref="calme" ${prefs.calme ? 'checked' : ''} /><span></span></label></div>
    <div class="settings-actions end"><button class="ghost small" id="themeReset">Rétablir le thème par défaut</button></div>`;

  brancherTexte(box, renderAppearance);
  // Modifier une valeur du studio part du theme affiche et le rend personnalise.
  const persoAvec = (k, v) => T.set({ preset: 'perso', custom: { ...T.editable(), [k]: v } });
  for (const b of box.querySelectorAll('[data-preset]')) b.onclick = () => { T.set({ preset: b.dataset.preset }); renderAppearance(); };
  for (const g of box.querySelectorAll('[data-seg]')) {
    for (const b of g.querySelectorAll('button')) {
      b.onclick = () => {
        if (g.dataset.seg === 'mode') T.mode(b.dataset.v === 'defaut' ? 'sombre' : b.dataset.v);
        else persoAvec(g.dataset.seg, b.dataset.v);
        renderAppearance();
      };
    }
  }
  for (const input of box.querySelectorAll('input[data-k]')) {
    input.oninput = () => {
      const v = input.type === 'range' ? Number(input.value) : input.value;
      if (input.type === 'range') $(`th-${input.dataset.k}`).textContent = `${v}${input.dataset.unit}`;
      persoAvec(input.dataset.k, v);
      for (const c of box.querySelectorAll('[data-preset]')) c.classList.toggle('on', c.dataset.preset === 'perso');
    };
    // Une fois la couleur choisie, la carte « Personnalisé » apparait dans la grille.
    input.onchange = () => renderAppearance();
  }
  for (const c of box.querySelectorAll('input[data-pref]')) c.onchange = () => T.set({ [c.dataset.pref]: c.checked });
  $('themeReset').onclick = () => { T.reset(); renderAppearance(); };
}

/* ---------------------------------------------------------- accueil guide */

const ONB_KEY = 'hub.accueilFait';
const ONB_ETAPES = ['Bienvenue', 'Compte Minecraft', 'Apparence', 'C’est prêt'];
let onbEtape = 0;
let onbPropose = false;

let onbEnAttente = false;
const guideEnCours = () => onbEnAttente || !$('onb').hidden || !$('tour').hidden;

/** Fin de l'accueil ou de la visite : les notes de version mises de cote s'affichent. */
function reprendreNotes() {
  if (!whatsNewCurrent && whatsNewQueue.length && !guideEnCours()) nextWhatsNew();
}

function maybeOnboarding() {
  if (onbPropose || !state?.loggedIn || state.instancesSource === 'pending' || readPref(ONB_KEY, false)) return;
  onbPropose = true;
  onbEnAttente = true;
  setTimeout(() => openOnboarding(0), 700);
}

/** Memoire conseillee : une reserve pour Windows (le quart, 2 Go au moins), 4 a 6 Go pour le jeu. */
function ramConseillee() {
  const total = state.totalRamGb || 8;
  const reserve = Math.max(2, Math.round(total * 0.25));
  const cible = total >= 16 ? 6 : total >= 12 ? 5 : 4;
  return Math.max(2, Math.min(cible, total - reserve));
}

function finirAccueil(reprendre = true) {
  writePref(ONB_KEY, true);
  $('onb').hidden = true;
  $('onb').replaceChildren();
  if (reprendre) reprendreNotes();
}

function openOnboarding(etape) {
  onbEtape = etape;
  onbEnAttente = false;
  // L'accueil passe avant les notes de version : celle deja ouverte retourne dans la file.
  if (whatsNewCurrent) { whatsNewQueue.unshift(whatsNewCurrent); whatsNewCurrent = null; $('whatsNew').hidden = true; }
  const layer = $('onb');
  const T = window.hubTheme;
  const nom = state.profile?.username || '';
  const ligne = (t, d, droite = '') => `<div class="onb-row"><div><b>${t}</b>${d ? `<span>${d}</span>` : ''}</div>${droite}</div>`;
  const comptes = state.accounts || [];
  const contenus = [
    () => ({
      h: `Bienvenue${nom ? ` ${esc(nom)}` : ''}`,
      p: 'Tous les serveurs de la communauté au même endroit.',
      c: '',
      next: 'Commencer',
    }),
    () => ({
      h: comptes.length ? 'Compte Minecraft ajouté' : 'Ajoute ton compte Minecraft',
      p: '',
      c: comptes.length ? comptes.map((a) => ligne(esc(a.username), TYPES[a.type] || '', '<span class="fait">Prêt</span>')).join('')
        : state.microsoftEnabled ? `<div class="onb-ms">${blocMicrosoft()}</div>` : ligne('Connexion Microsoft indisponible', ''),
      next: comptes.length ? 'Continuer' : 'Plus tard',
      discret: !comptes.length,
    }),
    () => ({
      h: 'Choisis ton thème',
      p: '',
      c: `<div class="onb-themes">${T.PRESETS.map((p) => `<button class="onb-theme${T.get().preset === p.id ? ' on' : ''}" data-preset="${p.id}" aria-pressed="${T.get().preset === p.id}" data-st="--tb:${p.base};--ta:${p.accent}"><i></i><span>${esc(p.name)}</span></button>`).join('')}</div>
        ${ligne('Taille du texte', '', segTexte())}`,
      next: 'Continuer',
    }),
    () => ({
      h: 'C’est prêt',
      p: '',
      c: ligne('Afficher mon statut sur Discord', '', `<label class="switch"><input type="checkbox" id="onbDiscord" aria-label="Afficher mon statut sur Discord" ${$('discordPresence').checked ? 'checked' : ''} /><span></span></label>`)
        + ligne('Recherche rapide', '', `<kbd>${RECHERCHE}</kbd>`),
      next: 'Voir les serveurs',
      alt: 'Faire la visite',
      altRun: () => { finirAccueil(false); startTour(); },
      run: () => { finirAccueil(); return 'fin'; },
    }),
  ];
  const c = contenus[etape]();
  const fonds = ['img/hub-fond.webp', 'img/elysium-fond.png', 'img/lastlife-fond.jpg', 'img/everglades-fond.jpg'];
  layer.innerHTML = `<div class="onb-card" role="dialog" aria-modal="true" aria-labelledby="onbTitre">
    <div class="onb-art" data-st="background-image:url('${fonds[etape]}')"><img src="img/hubrp-epure.svg" alt="" width="40" height="40" />
      <ol class="onb-steps">${ONB_ETAPES.map((n, i) => `<li class="${i === etape ? 'on' : i < etape ? 'done' : ''}"${i === etape ? ' aria-current="step"' : ''}><i>${i < etape ? '✓' : i + 1}</i>${n}</li>`).join('')}</ol></div>
    <div class="onb-body"><h2 id="onbTitre">${c.h}</h2>${c.p ? `<p class="onb-lead">${c.p}</p>` : ''}<div class="onb-content">${c.c}</div>
      <div class="onb-foot">${etape ? '<button class="dc-btn ghost" data-onb="back">Retour</button>' : ''}<span class="grow"></span>
        ${c.alt || c.discret ? '' : '<button class="dc-btn ghost" data-onb="skip">Passer</button>'}${c.alt ? `<button class="dc-btn" data-onb="alt">${c.alt}</button>` : ''}<button class="${c.discret ? 'dc-btn' : 'cle'}" data-onb="next">${c.next}</button></div></div></div>`;
  // Meme etape redessinee (choix d'un theme, code recu) : pas de nouvelle entree.
  layer.classList.toggle('stable', !layer.hidden);
  layer.hidden = false;
  for (const b of layer.querySelectorAll('[data-preset]')) b.onclick = () => { T.set({ preset: b.dataset.preset }); openOnboarding(onbEtape); $('onb').querySelector(`[data-preset="${b.dataset.preset}"]`)?.focus(); };
  brancherTexte(layer, () => openOnboarding(onbEtape));
  brancherMicrosoft(layer);
  const discord = $('onbDiscord');
  if (discord) {
    discord.onchange = async () => {
      try { discord.checked = await api.setDiscordPresence(discord.checked); } catch { discord.checked = !discord.checked; }
      $('discordPresence').checked = discord.checked;
    };
  }
  for (const b of layer.querySelectorAll('[data-onb]')) {
    b.onclick = async () => {
      const k = b.dataset.onb;
      if (ms?.encours) api.cancelMicrosoft();
      if (k === 'skip') return finirAccueil();
      if (k === 'back') return openOnboarding(onbEtape - 1);
      if (k === 'alt') { if (c.altRun) return c.altRun(); return openOnboarding(onbEtape + 1); }
      if (c.run && (await c.run()) === 'fin') return;
      openOnboarding(onbEtape + 1);
    };
  }
  layer.querySelector('.copier, [data-ms], [data-onb="next"]')?.focus();
}

/* ---------------------------------------------------------- visite guidee */

const VISITE = [
  ['.nav-list', 'Pages', 'Bibliothèque, Découverte, Amis, Compte, Actualités, Paramètres.'],
  ['.rail-lists', 'Tes serveurs', 'Favoris, puis récents.'],
  ['#btnSearch', 'Recherche rapide', RECHERCHE],
  ['#btnAccount', 'Profil', 'Statut, comptes, déconnexion.'],
  ['#btnDrawer', 'Activité', 'Téléchargements et journal de la session.'],
  ['#homeServers', 'Bibliothèque', 'Tes serveurs, prêts à jouer.'],
];
let visite = [];
let visiteEtape = 0;

function startTour() {
  select('home');
  closePalette();
  setTimeout(() => {
    visite = VISITE.filter(([sel]) => { const el = document.querySelector(sel); return el && el.offsetParent !== null; });
    if (!visite.length) return;
    visiteEtape = 0;
    $('tour').hidden = false;
    placeTour();
  }, 250);
}

function endTour() { $('tour').hidden = true; reprendreNotes(); }

function placeTour() {
  const [sel, titre, texte] = visite[visiteEtape];
  const el = document.querySelector(sel);
  if (!el) return endTour();
  const r = el.getBoundingClientRect();
  const pad = 5;
  Object.assign($('tourHole').style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${Math.min(r.height, innerHeight - r.top - 50) + pad * 2}px` });
  const tip = $('tourTip');
  const dernier = visiteEtape === visite.length - 1;
  tip.innerHTML = `<b>${titre}</b><p>${texte}</p><div class="tour-foot"><span>${visiteEtape + 1} / ${visite.length}</span><button class="dc-btn ghost" data-t="end">Passer</button>${visiteEtape ? '<button class="dc-btn" data-t="prev">Retour</button>' : ''}<button class="dc-btn primary" data-t="next">${dernier ? 'Terminer' : 'Suivant'}</button></div>`;
  const w = 300;
  let x = r.right + 14;
  let y = r.top;
  if (x + w > innerWidth - 10) x = r.left - w - 14;
  if (x < 10) { x = Math.min(Math.max(10, r.left), innerWidth - w - 10); y = r.bottom + 14; }
  // Zone plus grande que l'ecran disponible : la bulle se range en bas a droite, par-dessus.
  if (r.height > innerHeight * 0.5 || r.width > innerWidth * 0.6) { x = innerWidth - w - 24; y = innerHeight - 200; }
  y = Math.min(Math.max(54, y), innerHeight - 190);
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
  for (const b of tip.querySelectorAll('[data-t]')) {
    b.onclick = () => {
      if (b.dataset.t === 'end') return endTour();
      visiteEtape += b.dataset.t === 'next' ? 1 : -1;
      if (visiteEtape >= visite.length) return endTour();
      placeTour();
    };
  }
  tip.querySelector('[data-t="next"]').focus();
}

/* ------------------------------------------------------------ performances */

let perf = null;

function ajouterMesure(ev) {
  if (!perf || perf.id !== ev.instance) perf = { id: ev.instance, cpu: [], ram: [], ramMax: ev.ramMax || 0 };
  perf.cpu.push(ev.cpu);
  perf.ram.push(ev.ram);
  perf.ramMax = ev.ramMax || perf.ramMax;
  if (perf.cpu.length > 90) { perf.cpu.shift(); perf.ram.shift(); }
  if (selected?.id === ev.instance) renderPerf();
}

function courbe(valeurs, max, classe) {
  if (valeurs.length < 2) return `<svg class="spark ${classe}" viewBox="0 0 300 70" preserveAspectRatio="none"></svg>`;
  const n = Math.max(valeurs.length - 1, 1);
  const pts = valeurs.map((v, i) => `${((i / n) * 300).toFixed(1)} ${(66 - Math.min(1, v / (max || 1)) * 60).toFixed(1)}`);
  return `<svg class="spark ${classe}" viewBox="0 0 300 70" preserveAspectRatio="none"><path class="area" d="M${pts.join(' L')} L300 70 L0 70Z"/><path class="line" d="M${pts.join(' L')}"/></svg>`;
}

function renderPerf() {
  const box = $('serverPerf');
  if (!box) return;
  const ici = selected && activity?.id === selected.id && activity.phase === 'playing' && perf?.id === selected.id;
  box.hidden = !ici;
  if (!ici) return;
  const go = (b) => (b / 1024 ** 3).toFixed(1).replace('.', ',');
  const moy = (a) => Math.round(a.reduce((x, y) => x + y, 0) / (a.length || 1));
  const cpu = perf.cpu.at(-1) ?? 0;
  const ram = perf.ram.at(-1) ?? 0;
  box.innerHTML = `<h2 class="panel-title">Performances en direct</h2>
    <div class="perf-grid">
      <div class="perf-card"><div class="perf-head"><span>Processeur</span><b>${cpu} %</b></div>${courbe(perf.cpu, 100, 'cpu')}<small>Moyenne ${moy(perf.cpu)} %, pic ${Math.max(...perf.cpu)} %</small></div>
      <div class="perf-card"><div class="perf-head"><span>Mémoire du jeu</span><b>${go(ram)}${perf.ramMax ? ` / ${go(perf.ramMax)}` : ''} Go</b></div>${courbe(perf.ram, perf.ramMax || Math.max(...perf.ram) * 1.2, 'ram')}<small>Pic ${go(Math.max(...perf.ram))} Go${perf.ramMax && Math.max(...perf.ram) > perf.ramMax * 0.92 ? ', proche du plafond' : ''}</small></div>
    </div>`;
}


/* ------------------------------------------------- pages de parametres */

const ligneReglage = (titre, texte, droite) => `<div class="settings-card" data-nomme><div><strong>${titre}</strong>${texte ? `<p>${texte}</p>` : ''}</div>${droite}</div>`;
const interrupteur = (id, on) => `<label class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''} /><span></span></label>`;
/** Curseur avec sa valeur en pastille et ses reperes, comme dans le studio de themes. */
const curseurReglage = (id, titre, texte, min, max, valeur, rendu, reperes) => `<div class="settings-card column slider-card">
  <div class="slider-head"><div><strong>${titre}</strong><p>${texte}</p></div><b class="slider-val" id="${id}Val">${rendu(valeur)}</b></div>
  <input type="range" id="${id}" min="${min}" max="${max}" value="${valeur}" />
  <div class="slider-marks">${reperes.map((r) => `<span>${r}</span>`).join('')}</div></div>`;

/* Notifications : bureau Windows et alertes par serveur. Gardees sur ce PC. */
const NOTIF_KEY = 'hub.notifs';
const notifPrefs = () => ({ bureau: true, majs: true, annonces: true, amis: true, serveurs: {}, ...readPref(NOTIF_KEY, {}) });
const alerteServeur = (id) => notifPrefs().serveurs[id] !== false;

/** Alerte du bureau : seulement si le joueur la veut, et quand le launcher n'est pas sous ses yeux. */
function notifier(genre, titre, texte, { instance = null, force = false } = {}) {
  if (!force) ajouterNotif(genre, titre, texte, instance);
  const p = notifPrefs();
  if (!force && (!p.bureau || !p[genre] || (instance && !alerteServeur(instance)) || document.hasFocus())) return;
  try {
    const n = new Notification(titre, { body: texte, silent: false });
    n.onclick = () => { api.showWindow?.(); ouvrirVue({ vue: genre, instance }); };
  } catch { /* notifications refusees par le systeme */ }
}

function renderNotifsPanel() {
  const p = notifPrefs();
  const lib = orderedInstances();
  $('panel-notifs').innerHTML = `
    <div class="settings-card"><div><strong>Alertes du launcher et du bureau</strong></div><button class="ghost small" id="notifTest">Tester la notification</button></div>
    ${ligneReglage('Notifications du bureau', '', interrupteur('nBureau', p.bureau))}
    ${ligneReglage('Mises à jour des serveurs', '', interrupteur('nMajs', p.majs))}
    ${ligneReglage('Annonces et événements', '', interrupteur('nAnnonces', p.annonces))}
    ${ligneReglage('Demandes d’amis', '', interrupteur('nAmis', p.amis))}
    <h3 class="settings-subtitle">Alertes par serveur</h3>
    ${lib.length ? lib.map((i) => `<div class="settings-card server-alert"><div class="sa-id">${i.logo ? `<img src="${esc(i.logo)}" alt="" />` : ''}<div><strong>${favorites().includes(i.id) ? '<span class="sa-star">★</span> ' : ''}${esc(i.name)}</strong><p>${esc(i.tagline || `Minecraft ${i.minecraft}`)}</p></div></div><label class="switch"><input type="checkbox" data-srv="${esc(i.id)}" ${alerteServeur(i.id) ? 'checked' : ''} /><span></span></label></div>`).join('') : '<p class="settings-hint">Bibliothèque vide.</p>'}`;
  const save = (patch) => writePref(NOTIF_KEY, { ...notifPrefs(), ...patch });
  for (const [id, k] of [['nBureau', 'bureau'], ['nMajs', 'majs'], ['nAnnonces', 'annonces'], ['nAmis', 'amis']]) $(id).onchange = (e) => save({ [k]: e.target.checked });
  for (const c of $('panel-notifs').querySelectorAll('[data-srv]')) c.onchange = () => save({ serveurs: { ...notifPrefs().serveurs, [c.dataset.srv]: c.checked } });
  $('notifTest').onclick = () => notifier('majs', 'Launcher du HUB', 'Notification de test', { force: true });
}

async function renderMajsPanel() {
  const r = await api.getSettings().catch(() => null) || { updateEvery: 30, autoUpdate: true };
  $('panel-majs').innerHTML = `
    <div class="settings-card"><div><strong>Launcher ${esc(state.version)}</strong><p id="majsStatus"></p></div><button class="ghost small" id="majsCheck">Vérifier maintenant</button></div>
    ${ligneReglage('Mise à jour automatique des serveurs', '', '<span class="pill ok">Toujours</span>')}
    ${ligneReglage('Installer les mises à jour du launcher à la fermeture', '', interrupteur('majsAuto', r.autoUpdate))}
    ${curseurReglage('majsEvery', 'Fréquence de vérification', '', 5, 60, r.updateEvery, (v) => `Toutes les ${v} min`, ['5 min', '30 min', '60 min'])}`;
  $('majsAuto').onchange = (e) => api.setSettings({ autoUpdate: e.target.checked });
  $('majsEvery').oninput = (e) => { $('majsEveryVal').textContent = `Toutes les ${e.target.value} min`; };
  $('majsEvery').onchange = (e) => api.setSettings({ updateEvery: Number(e.target.value) });
  $('majsCheck').onclick = async () => {
    const b = $('majsCheck');
    b.disabled = true;
    $('majsStatus').textContent = 'Recherche…';
    try {
      const u = await api.checkUpdate();
      $('majsStatus').textContent = { dev: 'Indisponible en développement', latest: 'À jour', downloading: `Version ${u.version} en téléchargement`, ready: `Version ${u.version} prête` }[u.state] || '';
    } catch { $('majsStatus').textContent = 'Le serveur de mises à jour ne répond pas.'; }
    b.disabled = false;
  };
}

async function renderDlPanel() {
  const r = await api.getSettings().catch(() => null) || { concurrency: 10, speedLimit: 0 };
  const vitesse = (v) => (Number(v) ? `${v} Mo/s` : 'Illimitée');
  $('panel-dl').innerHTML = `
    ${curseurReglage('dlFlux', 'Téléchargements simultanés', '', 1, 16, r.concurrency, (v) => `${v} flux`, ['1 (doux)', '10 (par défaut)', '16 (max)'])}
    ${curseurReglage('dlVitesse', 'Limite de vitesse', '', 0, 100, r.speedLimit, vitesse, ['Illimitée', '50 Mo/s', '100 Mo/s'])}
    <div class="settings-card"><div><strong>Dossier des données du jeu</strong><p class="mono-path">${esc(r.dataDir || '')}</p></div><div class="settings-actions"><button class="ghost small" id="dlOpen">Ouvrir</button><button class="ghost small" id="dlMove">Déplacer</button>${r.dataDirDefaut === false ? '<button class="ghost small" id="dlDefaut">Par défaut</button>' : ''}</div></div>
    <p class="settings-hint" id="dlMoveNote"></p>`;
  $('dlFlux').oninput = (e) => { $('dlFluxVal').textContent = `${e.target.value} flux`; };
  $('dlFlux').onchange = (e) => api.setSettings({ concurrency: Number(e.target.value) });
  $('dlVitesse').oninput = (e) => { $('dlVitesseVal').textContent = vitesse(e.target.value); };
  $('dlVitesse').onchange = (e) => api.setSettings({ speedLimit: Number(e.target.value) });
  $('dlOpen').onclick = () => api.openDataDir();
  const deplacer = async (cible) => {
    if (!cible) return;
    for (const b of document.querySelectorAll('#panel-dl button')) b.disabled = true;
    $('dlMoveNote').textContent = 'Déplacement en cours…';
    const res = await api.moveDataDir?.(cible).catch((err) => ({ ok: false, erreur: err.message }));
    $('dlMoveNote').textContent = res?.ok ? '' : res?.erreur || 'Échec du déplacement';
    if (res?.ok) renderDlPanel(); else for (const b of document.querySelectorAll('#panel-dl button')) b.disabled = false;
  };
  $('dlMove').onclick = async () => deplacer(await api.chooseDataDir?.());
  if ($('dlDefaut')) $('dlDefaut').onclick = () => deplacer('defaut');
}

async function renderMaterielPanel() {
  $('panel-materiel').innerHTML = '<p class="settings-hint">Analyse du PC…</p>';
  const h = await api.hardware().catch(() => null);
  if (!h) { $('panel-materiel').innerHTML = '<p class="settings-hint">Le matériel n’a pas pu être lu.</p>'; return; }
  const conseil = ramConseillee();
  const legere = h.ramGb <= 8 || h.integrated || h.threads <= 4;
  const ligne = (k, v) => `<div class="kv-row"><span>${k}</span><b>${esc(v)}</b></div>`;
  $('panel-materiel').innerHTML = `
    <div class="settings-card"><div><strong>Ce ${PC}</strong></div><button class="home-btn" id="hwOptimise">Optimiser automatiquement</button></div>
    <div class="kv">${ligne('Processeur', `${h.cpu} (${h.threads} cœurs logiques)`)}${ligne('Carte graphique', h.gpu)}${ligne('Mémoire', `${h.ramGb} Go`)}${ligne('Espace disque libre', h.freeGb == null ? 'Inconnu' : `${h.freeGb} Go`)}${ligne('Mémoire conseillée pour le jeu', `${conseil} Go (réglage actuel : ${$('ram').value} Go)`)}${ligne('Shaders et horizon lointain', legere ? 'Déconseillés' : 'Supportés')}</div>
    <p class="settings-hint" id="hwNote"></p>`;
  $('hwOptimise').onclick = async () => {
    $('ram').value = conseil;
    $('ramValue').textContent = `${conseil} Go`;
    await api.setRam({ max: conseil });
    $('hwNote').textContent = `Mémoire allouée : ${conseil} Go`;
    renderMaterielPanel();
  };
}


/** Actualites arrivees depuis la derniere fois : une alerte chacune, une seule fois. Rien au tout premier chargement. */
const ACTUS_NOTIF_KEY = 'hub.actusNotifiees';
function annoncerActus() {
  const items = feed?.items || [];
  if (!items.length) return;
  const deja = readPref(ACTUS_NOTIF_KEY, null);
  const ids = items.map((i) => i.id).filter(Boolean);
  if (deja) {
    for (const item of items.filter((i) => i.id && !deja.includes(i.id)).slice(0, 3)) {
      const src = sourceOf(item);
      if (src && !enBiblio(src.id)) continue;
      notifier('annonces', item.title || 'Nouvelle actualité', src ? src.name : 'Le HUB du RP', { instance: src?.id || null });
    }
  }
  writePref(ACTUS_NOTIF_KEY, [...new Set([...(deja || []), ...ids])].slice(-300));
}


/* ------------------------------------------------ onglets de la page serveur */

let serverTab = 'apercu';
const modsHome = { parent: null, next: null };

/** La fenetre des mods vit dans l'onglet ; on la rend a la page en le quittant. */
function rendreMods() {
  const m = $('mods');
  if (!m.classList.contains('inline')) return;
  m.classList.remove('inline');
  if (!m.hidden) closeMods();
  if (modsHome.parent) modsHome.parent.insertBefore(m, modsHome.next);
}

function showServerTab(tab) {
  if (!selected) return;
  // La fenetre des mods est rangee chez elle des qu'elle est dans le panneau, meme quand on
  // reclique sur l'onglet ouvert : vider le panneau sans l'en sortir la detache du document,
  // $('mods') ne la trouve plus et chaque onglet suivant plante.
  if ($('serverPane').contains($('mods'))) rendreMods();
  serverTab = tab;
  for (const b of $('serverTabs').querySelectorAll('[data-stab]')) b.setAttribute('aria-current', String(b.dataset.stab === tab));
  const pane = $('serverPane');
  $('serverBody').hidden = tab !== 'apercu';
  pane.hidden = tab === 'apercu';
  // L'onglet choisi se rapproche : la banniere ne cache plus la moitie de l'ecran.
  $('hero').classList.toggle('reduit', tab !== 'apercu');
  pane.replaceChildren();
  if (tab === 'mods' || tab === 'packs') {
    // Deux onglets pour une meme fenetre : les mods d'un cote, packs de textures et shaders de l'autre.
    const m = $('mods');
    modsHome.parent = modsHome.parent || m.parentNode;
    modsHome.next = modsHome.next || m.nextSibling;
    m.classList.add('inline');
    m.classList.toggle('seul-mods', tab === 'mods');
    m.classList.toggle('seul-packs', tab === 'packs');
    pane.append(m);
    openMods(tab === 'mods' ? 'mods' : modsKind === 'shaders' ? 'shaders' : 'textures');
  } else if (tab === 'perf') {
    renderPerfTab();
  } else if (tab === 'jeu') {
    renderJeuTab();
  }
}

function renderPerfTab() {
  const pane = $('serverPane');
  const enJeu = activity?.id === selected.id && activity.phase === 'playing';
  pane.innerHTML = `
    <div id="perfTo"></div>
    <div class="panel console-panel">
      <div class="console-head"><h2 class="panel-title">Console du jeu</h2><span class="console-count" id="conCount"></span><span class="grow"></span>
        <div class="seg" id="conFiltre">${[['tout', 'Tout'], ['info', 'Infos'], ['warn', 'Avertissements'], ['err', 'Erreurs']].map(([k, l]) => `<button data-f="${k}" aria-pressed="${k === consoleFiltre}">${l} <em data-n="${k}"></em></button>`).join('')}</div></div>
      <div class="console-tools">
        <label class="search-field grow"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg><input id="conQ" placeholder="Filtrer les lignes" autocomplete="off" /></label>
        <button class="dc-btn${consoleAuto ? ' on' : ''}" id="conAuto">Défilement auto</button>
        <button class="dc-btn" id="conCopy">Tout copier</button>
        <button class="dc-btn" id="conShare">Partager</button>
        <button class="dc-btn" id="conClear">Effacer</button>
      </div>
      <pre class="console-view" id="conView"></pre>
    </div>`;
  for (const b of $('conFiltre').querySelectorAll('button')) b.onclick = () => { consoleFiltre = b.dataset.f; renderPerfTab(); };
  $('conQ').oninput = () => peindreConsole();
  $('conAuto').onclick = () => { consoleAuto = !consoleAuto; $('conAuto').classList.toggle('on', consoleAuto); };
  $('conCopy').onclick = () => navigator.clipboard?.writeText(consoleLignes.map((l) => l.t).join('\n'));
  $('conShare').onclick = async () => { await openLogs('jeu'); askShare(); };
  $('conClear').onclick = () => { consoleLignes = []; peindreConsole(); };
  peindreConsole();
  peindrePerf();
  const t = setInterval(() => { if (!$('perfTo')?.isConnected) return clearInterval(t); if (enJeu || activity?.id === selected?.id) peindrePerf(); }, 2000);
}

/* Partie en cours ou derniere partie de la session : processus, duree, sortie. */
let session = null;

function peindrePerf() {
  const box = $('perfTo');
  if (!box || !selected) return;
  const p = perf?.id === selected.id ? perf : { cpu: [], ram: [], ramMax: 0 };
  const s = session?.id === selected.id ? session : null;
  const enJeu = activity?.id === selected.id && (activity.phase === 'playing' || activity.phase === 'starting');
  const mo = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1).replace('.', ',')} Go` : `${Math.round(b / 1024 ** 2)} Mo`);
  const moy = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const pic = (a) => (a.length ? Math.max(...a) : 0);
  const tuile = (k, v) => `<div class="pt-tuile"><span>${k}</span><b>${v}</b></div>`;
  const carte = (titre, icone, valeur, courbeHtml, tuiles) => `<section class="panel pt-carte">
      <header class="pt-tete"><span class="pt-titre">${icone}${titre}</span><span class="pt-val"><b>${valeur}</b><small>Temps réel</small></span></header>
      <div class="pt-graphe">${courbeHtml}</div>
      <div class="pt-tuiles">${tuiles}</div></section>`;
  const cpu = p.cpu.at(-1) ?? 0;
  const ram = p.ram.at(-1) ?? 0;
  const duree = s ? Math.floor(((s.fin || Date.now()) - s.debut) / 1000) : 0;
  const hms = [Math.floor(duree / 3600), Math.floor(duree / 60) % 60, duree % 60].map((n) => String(n).padStart(2, '0')).join(':');
  const r = jeuReglages || {};
  const etat = enJeu ? 'En jeu' : s?.fin ? (s.code === 'plantage' ? 'Arrêté par un plantage' : `Fermé avec le code ${s.code ?? 'inconnu'}`) : 'Aucune partie';
  const puce = (t) => `<span class="pt-puce">${esc(t)}</span>`;
  box.innerHTML = `<div class="pt-grille">
      ${carte('Historique du processeur', '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="pt-ic cpu"><rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/></svg>', `${cpu} %`, courbe(p.cpu, 100, 'cpu'), tuile('Actuel', `${cpu} %`) + tuile('Moyenne', `${Math.round(moy(p.cpu))} %`) + tuile('Pic', `${pic(p.cpu)} %`))}
      ${carte('Mémoire du jeu', '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="pt-ic ram"><path d="M3 9h18v8H3z"/><path d="M7 9V6M11 9V6M15 9V6M19 9V6M6 13h2M10 13h2"/></svg>', mo(ram), courbe(p.ram, p.ramMax || pic(p.ram) * 1.2, 'ram'), tuile('Actuel', mo(ram)) + tuile('Moyenne', mo(moy(p.ram))) + tuile('Pic', mo(pic(p.ram))))}
    </div>
    <section class="panel pt-etat"><span class="pt-point${enJeu ? ' on' : s?.code === 'plantage' ? ' ko' : ''}"></span><b>${etat}</b><span class="grow"></span>
      ${s?.pid ? puce(`PID ${s.pid}`) : ''}${s ? puce(`Durée ${hms}`) : ''}${puce(r.gc === 'zgc' ? 'ZGC' : 'G1GC')}${p.ramMax ? puce(`Plafond ${mo(p.ramMax)}`) : ''}${puce(Number(r.maxFps) >= 260 || !r.maxFps ? 'FPS illimités' : `Limite ${r.maxFps} FPS`)}</section>`;
}

/* Console : lignes classees par gravite, gardees pour la session. */
let consoleLignes = [];
let consoleFiltre = 'tout';
let consoleAuto = true;
const graviteDe = (l) => (/\/(ERROR|FATAL)\]|Exception|^\s+at /.test(l) ? 'err' : /\/WARN\]/.test(l) ? 'warn' : 'info');

function ajouterConsole(text) {
  for (const t of String(text).split(/\r?\n/)) if (t.trim()) consoleLignes.push({ t, g: graviteDe(t) });
  if (consoleLignes.length > 3000) consoleLignes = consoleLignes.slice(-3000);
  if ($('conView')?.isConnected) peindreConsole();
}

function peindreConsole() {
  const view = $('conView');
  if (!view) return;
  const q = ($('conQ')?.value || '').toLowerCase();
  const n = { tout: consoleLignes.length, info: 0, warn: 0, err: 0 };
  for (const l of consoleLignes) n[l.g]++;
  for (const em of document.querySelectorAll('#conFiltre [data-n]')) em.textContent = `(${n[em.dataset.n]})`;
  $('conCount').textContent = `${consoleLignes.length} lignes`;
  const liste = consoleLignes.filter((l) => (consoleFiltre === 'tout' || l.g === consoleFiltre) && (!q || l.t.toLowerCase().includes(q))).slice(-800);
  view.innerHTML = liste.length ? liste.map((l) => `<span class="cl-${l.g}">${esc(l.t)}</span>`).join('\n') : '<span class="cl-vide">Aucune ligne.</span>';
  if (consoleAuto) view.scrollTop = view.scrollHeight;
}

/* Reglages du jeu : sous-menu a gauche, panneau a droite. */
let jeuSection = 'perf';
let jeuReglages = null;
const PRESETS_JEU = {
  leger: { renderDistance: 8, simulationDistance: 5, maxFps: 60 },
  equilibre: { renderDistance: 12, simulationDistance: 8, maxFps: 120 },
  eleve: { renderDistance: 18, simulationDistance: 10, maxFps: 260 },
};

async function renderJeuTab() {
  const pane = $('serverPane');
  if (!jeuReglages) jeuReglages = await api.gameSettings?.().catch(() => null) || { renderDistance: 12, simulationDistance: 8, maxFps: 260, fullscreen: false, gc: 'g1', surLancement: 'reduire', preset: 'equilibre' };
  // Rendu demande avant une attente : si le joueur a change d'onglet entre-temps, ecrire dans le
  // panneau effacerait l'onglet affiche (et la fenetre des mods qu'il contient).
  if (serverTab !== 'jeu' || !selected) return;
  const r = jeuReglages;
  // Instance a memoire propre (fixee par le HUB) : son curseur a elle, borne par son minimum.
  const propre = selected?.ram?.propre ? selected.ram : null;
  const ram = propre ? propre.max : Number($('ram').value) || state.ram?.max || 4;
  const plancher = propre?.plancher || 2;
  const max = Math.max(Number($('ram').max) || 16, plancher);
  const conseil = Math.max(ramConseillee(), propre ? ram : 0);
  const ramPreset = { leger: Math.max(plancher, Math.min(4, conseil)), equilibre: Math.max(plancher, conseil), eleve: Math.max(plancher, Math.min(max, conseil + 2)) };
  const regleRam = async (v) => {
    if (propre) {
      selected.ram = await api.setRam({ max: v, instance: selected.id });
      return;
    }
    $('ram').value = v; $('ramValue').textContent = `${v} Go`;
    await api.setRam({ max: v });
  };
  const curseur = (id, titre, val, min, maxi, rendu, reperes) => `<div class="slider-card settings-card column pj-curseur"><div class="slider-head"><div><strong>${titre}</strong></div><b class="slider-val" id="${id}Val">${rendu(val)}</b></div><input type="range" id="${id}" min="${min}" max="${maxi}" value="${val}" /><div class="slider-marks">${reperes.map((x) => `<span>${x}</span>`).join('')}</div></div>`;
  const fps = (v) => (Number(v) >= 260 ? 'Illimité' : `${v} images/s`);
  const sections = [['perf', 'Réglages de performance'], ['affichage', 'Affichage'], ['java', 'Java et stockage'], ['maintenance', 'Maintenance']];
  // Pictogrammes : curseurs, ecran, puce, cle.
  const ICONES_JEU = {
    perf: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
    affichage: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
    java: '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
    maintenance: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>',
  };
  let corps = '';
  if (jeuSection === 'perf') {
    corps = `<h3 class="jeu-titre">Réglages de performance</h3>
      <p class="pj-label">Préréglage ${PC}</p>
      <div class="pj-presets" id="jeuPreset">${[['leger', 'Basique'], ['equilibre', 'Équilibré'], ['eleve', 'Élevé'], ['perso', 'Personnalisé']].map(([k, l]) => `<button data-p="${k}" aria-pressed="${r.preset === k}">${l}</button>`).join('')}</div>
      ${curseur('jRam', 'Mémoire allouée', ram, plancher, max, (v) => `${v} Go (${v * 1024} Mo)`, [`Min ${plancher} Go`, `Conseillé ${conseil} Go`, `Plafond ${max} Go`])}
      ${curseur('jRender', 'Distance d’affichage', r.renderDistance, 2, 32, (v) => `${v} chunks`, ['2 chunks', '12 chunks', '32 chunks'])}
      ${curseur('jSim', 'Distance de simulation', r.simulationDistance, 5, 32, (v) => `${v} chunks`, ['5 chunks', '8 chunks', '32 chunks'])}`;
  } else if (jeuSection === 'affichage') {
    corps = `<h3 class="jeu-titre">Affichage et lancement</h3>
      <div class="settings-card"><div><strong>Plein écran</strong></div><label class="switch"><input type="checkbox" id="jFull" ${r.fullscreen ? 'checked' : ''} /><span></span></label></div>
      <div class="settings-card${r.fullscreen ? ' eteint' : ''}"><div><strong>Taille de la fenêtre</strong></div><div class="seg" id="jTaille">${TAILLES_JEU.map(([w, h, l]) => `<button data-w="${w}" data-h="${h}" aria-pressed="${(r.width || 0) === w && (r.height || 0) === h}" ${r.fullscreen ? 'disabled' : ''}>${l}</button>`).join('')}</div></div>
      ${curseur('jFps', 'Limite d’images par seconde', r.maxFps, 30, 260, fps, ['30', '120', 'Illimité'])}
      <div class="settings-card"><div><strong>Au lancement du jeu</strong></div><div class="seg" id="jLance"><button data-v="reduire" aria-pressed="${r.surLancement === 'reduire'}">Réduire le launcher</button><button data-v="garder" aria-pressed="${r.surLancement === 'garder'}">Le garder ouvert</button></div></div>`;
  } else if (jeuSection === 'java') {
    corps = `<h3 class="jeu-titre">Java et stockage</h3>
      <div class="settings-card"><div><strong>Ramasse-miettes</strong></div><div class="seg" id="jGc"><button data-v="g1" aria-pressed="${r.gc === 'g1'}">G1</button><button data-v="zgc" aria-pressed="${r.gc === 'zgc'}">ZGC</button></div></div>
      <div class="settings-card"><div><strong>Java</strong></div><span class="pill">Java 25</span></div>
      <div class="settings-card"><div><strong>Place du serveur</strong></div><span class="pill">${poidsCarte.get(selected.id) ? esc(taille(poidsCarte.get(selected.id))) : 'Non installé'}</span></div>
      <div class="settings-card"><div><strong>Dossier des données</strong></div><div class="settings-actions"><button class="ghost small" id="jDir">Ouvrir</button><button class="ghost small" id="jDeplacer">Déplacer</button></div></div>`;
  } else {
    corps = `<h3 class="jeu-titre">Fichiers et dépannage</h3>
      <div class="qa-list">
        <button class="qa" data-a="repair">Vérifier et réparer</button>
        <button class="qa" data-a="import">Importer mes touches et options</button>
        <button class="qa" data-a="dir">Ouvrir le dossier du jeu</button>
        <button class="qa" data-a="shots">Ouvrir les captures d’écran</button>
        <button class="qa" id="jVideo">Réinitialiser l’affichage</button>
      </div>
      ${selected?.installed ? `<h3 class="jeu-titre">Désinstaller</h3>
      <div class="settings-card"><div><strong>${esc(selected.name)}</strong><p>${poidsCarte.get(selected.id) ? esc(taille(poidsCarte.get(selected.id))) : ''}</p></div><div class="settings-actions"><button class="ghost small" id="jDesGarder">Garder mondes et captures</button><button class="ghost small danger" id="jDesTout">Tout supprimer</button></div></div>` : ''}`;
  }
  pane.innerHTML = `<div class="jeu-grid"><nav class="jeu-nav">${sections.map(([k, l]) => `<button data-s="${k}" aria-current="${k === jeuSection}"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONES_JEU[k]}</svg>${l}</button>`).join('')}</nav><div class="panel jeu-panel">${corps}</div></div>`;
  if ($('jDir')) $('jDir').onclick = () => api.openDataDir();
  if ($('jDeplacer')) $('jDeplacer').onclick = () => toggleSettings(true, 'dl');
  for (const b of pane.querySelectorAll('[data-s]')) b.onclick = () => { jeuSection = b.dataset.s; renderJeuTab(); };
  const garder = async (patch) => { jeuReglages = await api.setGameSettings?.(patch).catch(() => null) || { ...jeuReglages, ...patch }; };
  const lier = (id, rendu, onChange) => {
    const el = $(id);
    if (!el) return;
    el.oninput = () => { $(`${id}Val`).textContent = rendu(el.value); };
    el.onchange = () => onChange(Number(el.value));
  };
  lier('jRam', (v) => `${v} Go (${v * 1024} Mo)`, async (v) => { await regleRam(v); await garder({ preset: 'perso' }); renderJeuTab(); });
  lier('jRender', (v) => `${v} chunks`, async (v) => { await garder({ renderDistance: v, preset: 'perso' }); renderJeuTab(); });
  lier('jSim', (v) => `${v} chunks`, async (v) => { await garder({ simulationDistance: v, preset: 'perso' }); renderJeuTab(); });
  lier('jFps', fps, (v) => garder({ maxFps: v }));
  if ($('jFull')) $('jFull').onchange = async (e) => { await garder({ fullscreen: e.target.checked }); renderJeuTab(); };
  for (const b of pane.querySelectorAll('#jTaille button')) b.onclick = async () => { await garder({ width: Number(b.dataset.w), height: Number(b.dataset.h) }); renderJeuTab(); };
  for (const b of pane.querySelectorAll('#jLance button')) b.onclick = async () => { await garder({ surLancement: b.dataset.v }); renderJeuTab(); };
  for (const b of pane.querySelectorAll('#jGc button')) b.onclick = async () => { await garder({ gc: b.dataset.v }); renderJeuTab(); };
  for (const b of pane.querySelectorAll('#jeuPreset button')) {
    b.onclick = async () => {
      const p = b.dataset.p;
      if (p !== 'perso') {
        await regleRam(ramPreset[p]);
        await garder({ ...PRESETS_JEU[p], preset: p });
      } else await garder({ preset: 'perso' });
      renderJeuTab();
    };
  }
  for (const b of pane.querySelectorAll('[data-a]')) b.onclick = (e) => { e.stopPropagation(); showServerTab('apercu'); actionRapide(b.dataset.a); };
  if ($('jVideo')) $('jVideo').onclick = async () => { await ACTIONS.video.run(); $('jVideo').textContent = 'Affichage réinitialisé'; };
  // Deux clics : une desinstallation se rattrape mal.
  const desinstaller = (id, garderMondes) => async () => {
    const b = $(id);
    // Sans les mondes, la confirmation vient de Windows : pas de second clic en plus.
    if (garderMondes && b.dataset.arme !== '1') { b.dataset.arme = '1'; b.textContent = 'Confirmer'; setTimeout(() => { if (b.isConnected) renderJeuTab(); }, 5000); return; }
    const r = await api.uninstall?.(selected.id, { garder: garderMondes }).catch((err) => ({ ok: false, erreur: err.message }));
    if (r?.annule) return;
    if (!r?.ok) { b.textContent = r?.erreur || 'Échec'; return; }
    selected.installed = false;
    poidsCarte.delete(selected.id);
    poidsDemandes.clear();
    sessionLog.unshift({ t: heure(), text: `${selected.name} désinstallé${garderMondes ? ', mondes et captures gardés' : ''}` });
    await recharger();
    showServerTab('jeu');
  };
  if ($('jDesGarder')) $('jDesGarder').onclick = desinstaller('jDesGarder', true);
  if ($('jDesTout')) $('jDesTout').onclick = desinstaller('jDesTout', false);
}

const TAILLES_JEU = [[0, 0, 'Défaut'], [1280, 720, '720p'], [1600, 900, '900p'], [1920, 1080, '1080p'], [2560, 1440, '1440p']];

/* --------------------------------------------------------- menu du profil */

const STATUT_KEY = 'hub.statut';
const STATUTS = [['ligne', 'En ligne'], ['absent', 'Absent'], ['occupe', 'Ne pas déranger'], ['invisible', 'Invisible']];

function fermerProfil() {
  if ($('profil')?.contains(document.activeElement)) $('btnAccount').focus();
  $('profil')?.remove();
  $('btnAccount').setAttribute('aria-expanded', 'false');
}

function toggleProfil() {
  if ($('profil')) return fermerProfil();
  const statut = readPref(STATUT_KEY, 'ligne');
  const p = state.profile || {};
  const jeu = selected?.player || state.account;
  const menu = document.createElement('div');
  menu.id = 'profil';
  menu.className = 'profil';
  menu.setAttribute('role', 'menu');
  const item = (k, label, d) => `<button role="menuitem" data-p="${k}"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>${label}</button>`;
  const clair = document.documentElement.classList.contains('theme-clair');
  menu.innerHTML = `
    <div class="pf-head"><strong>${esc(p.username || 'Joueur')}</strong><span>${jeu ? `Joue en ${esc(jeu.username)}` : 'Aucun compte Minecraft'}</span></div>
    <p class="pf-title">Statut</p>
    <div class="pf-statuts">${STATUTS.map(([k, l]) => `<button data-s="${k}" role="menuitemradio" aria-checked="${k === statut}" class="${k === statut ? 'on' : ''}"><i class="st-${k}"></i>${l}</button>`).join('')}</div>
    <hr>
    ${item('profil', 'Profil et comptes', '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>')}
    ${item('apparence', 'Apparence', '<path d="M12 3a9 9 0 0 0 0 18c1.1 0 1.7-.9 1.4-1.9-.4-1.2.4-2.1 1.6-2.1H17a4 4 0 0 0 4-4c0-5.5-4-10-9-10z"/>')}
    ${item('theme', clair ? 'Thème sombre' : 'Thème clair', clair ? '<path d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z"/>' : '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2"/>')}
    ${item('tuto', 'Rejouer l’accueil guidé', '<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>')}
    <hr>
    ${item('logout', 'Se déconnecter', '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>')}`;
  document.body.append(menu);
  $('btnAccount').setAttribute('aria-expanded', 'true');
  const r = $('btnAccount').getBoundingClientRect();
  menu.style.top = `${r.bottom + 6}px`;
  menu.style.right = `${Math.max(8, innerWidth - r.right)}px`;
  for (const b of menu.querySelectorAll('[data-s]')) {
    b.onclick = (e) => {
      e.stopPropagation();
      writePref(STATUT_KEY, b.dataset.s);
      renderStatutPastille();
      // La presence vue par les amis suit le statut, quand la page Amis est branchee.
      const vers = { ligne: 'online', absent: 'away', occupe: 'dnd', invisible: 'invisible' }[b.dataset.s];
      api.friendsPresence?.({ mode: vers })?.catch?.(() => {});
      for (const x of menu.querySelectorAll('[data-s]')) { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', String(x === b)); }
    };
  }
  for (const b of menu.querySelectorAll('[data-p]')) {
    b.onclick = async () => {
      fermerProfil();
      const k = b.dataset.p;
      if (k === 'profil') toggleSettings(true, 'comptes');
      else if (k === 'apparence') toggleSettings(true, 'apparence');
      else if (k === 'theme') hubTheme.mode(clair ? 'sombre' : 'clair');
      else if (k === 'tuto') openOnboarding(0);
      else if (k === 'logout') { await api.logout(); toggleSettings(false); state = await api.getState(); renderSession(); }
    };
  }
  menu.querySelector('button').focus();
}

/** Point de statut sur la tete du compte, comme sur Discord. */
function renderStatutPastille() {
  const chip = $('btnAccount');
  let dot = chip.querySelector('.st-dot');
  if (!dot) { dot = document.createElement('i'); chip.append(dot); }
  dot.className = `st-dot st-${readPref(STATUT_KEY, 'ligne')}`;
}
setTimeout(() => { if ($('btnAccount')) renderStatutPastille(); }, 0);


/* ------------------------------------------------- centre de notifications */

const CENTRE_KEY = 'hub.centre';
const centre = () => readPref(CENTRE_KEY, []);
let clocheFiltre = 'tout';

/** Une entree : genre (majs, annonces, amis, systeme), titre, texte, serveur, date, lue. */
function ajouterNotif(genre, titre, texte, instance = null) {
  const liste = centre();
  // Deux fois la meme alerte dans l'heure : on garde la premiere.
  if (liste.some((n) => n.titre === titre && n.texte === texte && Date.now() - n.at < 3600e3)) return;
  writePref(CENTRE_KEY, [{ id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, genre, titre, texte, instance, at: Date.now(), lue: false }, ...liste].slice(0, 60));
  renderClocheDot();
  if ($('cloche')) renderCloche();
}

function renderClocheDot() {
  const n = centre().filter((x) => !x.lue).length;
  $('bellDot').hidden = !n;
}

function fermerCloche() {
  if ($('cloche')?.contains(document.activeElement)) $('btnBell').focus();
  $('cloche')?.remove();
  $('btnBell').setAttribute('aria-expanded', 'false');
}

function toggleCloche() {
  if ($('cloche')) return fermerCloche();
  fermerProfil();
  const box = document.createElement('div');
  box.id = 'cloche';
  box.className = 'cloche';
  document.body.append(box);
  const r = $('btnBell').getBoundingClientRect();
  box.style.top = `${r.bottom + 6}px`;
  box.style.right = `${Math.max(8, innerWidth - r.right)}px`;
  $('btnBell').setAttribute('aria-expanded', 'true');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', 'Notifications');
  renderCloche();
  box.querySelector('[data-f]').focus();
}

function renderCloche() {
  const box = $('cloche');
  if (!box) return;
  const filtres = [['tout', 'Tout'], ['majs', 'Mises à jour'], ['annonces', 'Annonces'], ['amis', 'Amis'], ['systeme', 'Système']];
  const liste = centre().filter((n) => clocheFiltre === 'tout' || n.genre === clocheFiltre);
  const icone = { majs: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>', annonces: '<path d="M4 4h13v16H6a2 2 0 0 1-2-2zM17 8h3v10a2 2 0 0 1-2 2M8 8h5M8 12h5"/>', amis: '<circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0M17 11l2 2 4-4"/>', systeme: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>' };
  gardantFocus(box, () => { box.innerHTML = `
    <div class="cl-head"><strong>Notifications</strong><button class="cl-clear" id="clClear">Effacer</button></div>
    <div class="cl-tabs">${filtres.map(([k, l]) => `<button data-f="${k}" aria-pressed="${k === clocheFiltre}" class="${k === clocheFiltre ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div class="cl-list">${liste.length ? liste.map((n) => `<button class="cl-item${n.lue ? '' : ' neuf'}" data-id="${esc(n.id)}"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icone[n.genre] || icone.systeme}</svg><span class="cl-tx"><b>${esc(n.titre)}</b><small>${esc(n.texte)}</small></span><time>${esc(quand(n.at))}</time></button>`).join('') : '<p class="cl-empty">Rien de neuf</p>'}</div>
    <div class="cl-foot"><span>Aussi sur le bureau</span><button id="clPrefs">Régler les notifications</button></div>`; });
  box.onclick = (e) => e.stopPropagation();
  for (const b of box.querySelectorAll('[data-f]')) b.onclick = () => { clocheFiltre = b.dataset.f; renderCloche(); };
  for (const b of box.querySelectorAll('.cl-item')) {
    b.onclick = () => {
      const n = centre().find((x) => x.id === b.dataset.id);
      writePref(CENTRE_KEY, centre().map((x) => (x.id === b.dataset.id ? { ...x, lue: true } : x)));
      renderClocheDot();
      fermerCloche();
      if (n?.instance && state.instances.some((i) => i.id === n.instance)) select(n.instance);
      else if (n?.genre === 'annonces') showFeed();
    };
  }
  $('clClear').onclick = () => { writePref(CENTRE_KEY, []); renderClocheDot(); renderCloche(); };
  $('clPrefs').onclick = () => { fermerCloche(); toggleSettings(true, 'notifs'); };
  // Ouvrir la cloche vaut lecture : le point s'eteint, les entrees gardent leur marque jusqu'a la prochaine fois.
  writePref(CENTRE_KEY, centre().map((x) => ({ ...x, lue: true })));
  renderClocheDot();
}


/* -------------------------------------------- bibliotheque */

let libFiltre = 'tout';
const VUE_KEY = 'hub.vueBiblio';
const ic = (d, w = 14) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const IC = {
  play: '<path d="M6 4l14 8-14 8z" fill="currentColor"/>',
  star: '<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
  dl: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>',
  refresh: '<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M3 21v-5h5"/>',
};
const fondDe = (i) => {
  const [from, to] = i.gradient || ['#1b2a4a', '#0d1420'];
  return i.background ? `url("${i.background}")` : `linear-gradient(160deg, ${from}, ${to})`;
};
const aMaj = (i) => Number.isInteger(i.build) && Number.isInteger(i.installedBuild) && i.build > i.installedBuild;

/** Bouton principal d'une carte, selon l'etat : comme le bouton Jouer de la page serveur. */
function boutonCarte(i) {
  const ici = activity?.id === i.id ? activity.phase : null;
  if (bloquee(i)) return { label: 'Voir', cls: '' };
  if (ici === 'playing') return { label: 'En jeu', cls: 'running', off: true };
  if (ici === 'install' || ici === 'starting') return { label: 'Préparation…', cls: '', off: true };
  if (activity && activity.phase !== 'done') return { label: i.installed ? 'Jouer' : 'Installer', cls: '', off: true };
  if (!i.installed) return { label: 'Installer', cls: '', icon: IC.dl };
  if (aMaj(i)) return { label: 'Mettre à jour', cls: 'update', icon: IC.dl };
  return { label: 'Jouer', cls: '', icon: IC.play };
}

function renderBiblio() {
  const grid = $('homeServers');
  if (!grid || !state) return;
  gardantFocus(grid, () => dessinerBiblio(grid));
}

function dessinerBiblio(grid) {
  const lib = orderedInstances();
  const neuf = !lib.length;
  const q = neuf ? '' : sansAccent($('libSearch').value.trim());
  const filtre = neuf ? 'tout' : libFiltre;
  const favs = favorites();
  const liste = (neuf ? state.instances : lib).filter((i) => !q || sansAccent(`${i.name} ${i.tagline || ''}`).includes(q))
    .filter((i) => (filtre === 'favoris' ? favs.includes(i.id) : filtre === 'installes' ? i.installed : filtre === 'non' ? !i.installed : true));
  const vue = neuf ? 'grille' : readPref(VUE_KEY, 'grille');
  grid.className = `home-servers lib-${vue}`;
  grid.replaceChildren();
  liste.forEach((i, rang) => grid.append(carteBiblio(i, rang)));
  if (!liste.length && (q || filtre !== 'tout')) {
    const vide = document.createElement('div');
    vide.className = 'lib-vide';
    vide.innerHTML = '<p>Aucun serveur trouvé</p><button class="dc-btn">Tout afficher</button>';
    vide.querySelector('button').onclick = () => { $('libSearch').value = ''; libFiltre = $('libFiltre').value = 'tout'; renderBiblio(); $('libSearch').focus(); };
    grid.append(vide);
  }
  demanderPoids(liste);
  const restants = state.instances.filter((i) => !enBiblio(i.id)).length;
  if (!neuf && restants && !q && filtre === 'tout') {
    const plus = document.createElement('button');
    plus.className = 'lc-ghost';
    plus.dataset.a = 'plus';
    plus.innerHTML = `${ic(IC.compass, 22)}<b>Découvrir</b><small>${restants} autre${restants > 1 ? 's' : ''} serveur${restants > 1 ? 's' : ''}</small>`;
    plus.onclick = () => showDiscover();
    grid.append(plus);
  }
}

function carteBiblio(i, rang) {
  const art = document.createElement('article');
  art.className = 'lc';
  art.dataset.id = i.id;
  art.style.setProperty('--i', Math.min(rang, 6));
  const live = enLigne(i);
  const b = boutonCarte(i);
  const fav = favorites().includes(i.id);
  const alerte = alerteServeur(i.id);
  const poids = !i.installed && poidsCarte.get(i.id) ? ` · ${taille(poidsCarte.get(i.id))}` : '';
  art.innerHTML = `
    <div class="lc-img">
      ${i.logo ? `<img class="lc-logo" src="${esc(i.logo)}" alt="" />` : ''}
      ${live ? `<span class="live">${esc(live)}</span>` : i.status?.label ? `<span class="live non">${esc(i.status.label)}</span>` : ''}
    </div>
    <div class="lc-body">
      <div class="lc-txt"><h3><button class="carte-lien">${esc(i.name)}</button></h3><small>${esc(etatCarte(i))}${esc(poids)}</small></div>
      <button class="lc-play ${b.cls}" data-a="play"${b.off ? ' disabled' : ''} aria-label="${esc(`${b.label} : ${i.name}`)}">${b.icon ? ic(b.icon, 13) : ''}<span>${esc(b.label)}</span></button>
    </div>
    <div class="lc-outils">
      <button class="lc-ic${fav ? ' fav' : ''}" data-a="fav" aria-pressed="${fav}" title="Favori" aria-label="${esc(`Favori : ${i.name}`)}">${ic(IC.star, 15)}</button>
      <button class="lc-ic${alerte ? ' alert' : ''}" data-a="alert" aria-pressed="${alerte}" title="Alertes de mise à jour" aria-label="${esc(`Alertes de mise à jour : ${i.name}`)}">${ic(IC.bell, 15)}</button>
      <button class="lc-ic" data-a="gear" title="Réglages" aria-label="${esc(`Réglages : ${i.name}`)}">${ic(IC.sliders, 15)}</button>
    </div>`;
  habiller(art.querySelector('.lc-img'), i, '--card');
  art.onclick = async (e) => {
    const btn = e.target.closest('[data-a]');
    if (!btn) return select(i.id);
    e.stopPropagation();
    const a = btn.dataset.a;
    if (a === 'fav') toggleFavorite(i.id);
    else if (a === 'alert') {
      writePref(NOTIF_KEY, { ...notifPrefs(), serveurs: { ...notifPrefs().serveurs, [i.id]: !alerteServeur(i.id) } });
      renderBiblio();
    } else if (a === 'gear') { await select(i.id); showServerTab('jeu'); }
    else if (a === 'play') { await select(i.id); if (!bloquee(i)) jouer(); }
  };
  return art;
}



/** Pastilles de la banniere, et etat des boutons Favori et Alertes. */
function renderHeroExtras() {
  if (!selected) return;
  const pills = $('heroPills');
  const c = selected.server?.host ? counts.get(selected.id) : undefined;
  const items = [
    c ? ['live', `${nf(c.online)} en ligne`] : c === null ? ['live non', 'Serveur hors ligne'] : playing.has(selected.id) ? ['live', `${nf(playing.get(selected.id))} en ligne`] : null,
    selected.status?.label ? ['alerte', selected.status.detail ? `${selected.status.label} · ${selected.status.detail}` : selected.status.label] : null,
    selected.tagline ? ['', selected.tagline] : null,
  ].filter(Boolean);
  pills.innerHTML = items.map(([k, t]) => `<span class="${k}">${esc(t)}</span>`).join('');
  const fav = favorites().includes(selected.id);
  $('heroFav').classList.toggle('on-fav', fav);
  $('heroFav').setAttribute('aria-pressed', String(fav));
  $('heroFav').title = fav ? 'Retirer des favoris' : 'Ajouter aux favoris';
  const alerte = alerteServeur(selected.id);
  $('heroAlert').classList.toggle('on-alert', alerte);
  $('heroAlert').setAttribute('aria-pressed', String(alerte));
  $('heroAlert').title = alerte ? 'Couper les alertes' : 'Recevoir les alertes';
}


/**
 * Visuel d'une instance : son image de fond, teintee de sa couleur. Sans image,
 * son logo agrandi et flou tient lieu de fond, pour qu'aucune carte ne reste un aplat vide.
 */
function habiller(el, i, prop) {
  if (!el) return;
  const teinte = i.accent || '#4c8dff';
  el.style.setProperty('--tint', teinte);
  el.style.setProperty(prop, fondDe(i));
  el.style.setProperty('--logo', i.logo ? `url("${i.logo}")` : 'none');
  el.classList.toggle('sans-fond', !i.background);
}


/* -------------------------------------------- choix de l'edition a l'installation */

const EDITION_KEY = 'hub.editions';

/**
 * Premiere installation d'un serveur : edition Complete (tous les mods optionnels),
 * Legere (aucun) ou Personnalisee (le joueur coche lui-meme). Sans mod optionnel,
 * rien a choisir : l'installation part tout de suite.
 */
async function choisirEdition(i) {
  if (bloquee(i)) return play({ only: true });
  const vue = await api.modsView?.(i.id).catch(() => null);
  const opt = vue?.optional || [];
  const choisie = readPref(EDITION_KEY, {})[i.id];
  if (!opt.length || choisie) return play({ only: true });
  const h = await api.hardware?.().catch(() => null);
  const legereConseillee = Boolean(h && (h.ramGb <= 8 || h.integrated || h.threads <= 4));
  let edition = legereConseillee ? 'legere' : 'complete';
  const poids = sizes.get(i.id);
  const layer = document.createElement('div');
  layer.className = 'edition-layer';
  const carte = (k, titre, texte) => `<button class="ed-card" data-e="${k}"><span class="ed-top"><b>${titre}</b>${(k === 'legere') === legereConseillee && k !== 'perso' ? '<span class="ed-badge">Conseillé</span>' : ''}</span><span>${texte}</span></button>`;
  const rendre = () => {
    layer.innerHTML = `<div class="ed-box" role="dialog" aria-modal="true" aria-labelledby="edTitre">
      <header class="ed-head"><h2 id="edTitre">Choisir l’édition de ${esc(i.name)}</h2><button class="win-btn" data-x="1" aria-label="Fermer"><svg width="12" height="12" viewBox="0 0 12 12" stroke="currentColor" stroke-width="1.2"><path d="M2 2l8 8M10 2l-8 8"/></svg></button></header>
      <div class="ed-cards">${carte('complete', 'Édition complète', `${opt.length} mod${opt.length > 1 ? 's' : ''} optionnel${opt.length > 1 ? 's' : ''} inclus`)}${carte('legere', 'Édition légère', 'Sans mod optionnel, plus d’images par seconde')}${carte('perso', 'Édition personnalisée', 'Tu choisis mod par mod')}</div>
      <div class="ed-info">${edition === 'legere' ? `Sans : ${opt.map((m) => esc(m.name)).join(', ')}` : edition === 'complete' ? `Avec : ${opt.map((m) => esc(m.name)).join(', ')}` : 'Choix dans l’onglet Mods'}</div>
      <footer class="ed-foot"><span>${poids ? taille(poids) : ''}</span><span class="grow"></span><button class="dc-btn ghost" data-x="1">Annuler</button><button class="dc-btn primary" id="edGo">${edition === 'perso' ? 'Choisir les mods' : 'Appliquer et installer'}</button></footer></div>`;
    for (const c of layer.querySelectorAll('.ed-card')) {
      c.classList.toggle('on', c.dataset.e === edition);
      c.setAttribute('aria-pressed', String(c.dataset.e === edition));
      c.onclick = () => { edition = c.dataset.e; layer.classList.add('stable'); rendre(); layer.querySelector(`[data-e="${edition}"]`).focus(); };
    }
    for (const x of layer.querySelectorAll('[data-x]')) x.onclick = () => layer.remove();
    layer.querySelector('#edGo').onclick = async () => {
      layer.remove();
      writePref(EDITION_KEY, { ...readPref(EDITION_KEY, {}), [i.id]: edition });
      if (edition === 'perso') { showServerTab('mods'); return; }
      for (const m of opt) await api.setOptionalMod?.(i.id, m.key, edition === 'complete').catch(() => {});
      play({ only: true });
    };
  };
  rendre();
  layer.onclick = (e) => { if (e.target === layer) layer.remove(); };
  document.body.append(layer);
}


/* Poids des serveurs pour les cartes : sur le disque une fois installe, a telecharger sinon. */
const poidsCarte = new Map();
const poidsDemandes = new Set();
function demanderPoids(liste) {
  const manquants = liste.filter((i) => !poidsDemandes.has(`${i.id}:${i.installed}`));
  if (!manquants.length) return;
  for (const i of manquants) poidsDemandes.add(`${i.id}:${i.installed}`);
  Promise.all(manquants.map(async (i) => {
    const bytes = await (i.installed ? api.instanceDisk?.(i.id) : api.instanceSize?.(i.id))?.catch?.(() => null);
    if (bytes > 0) poidsCarte.set(i.id, bytes);
  })).then(() => { if (!$('home').hidden) renderBiblio(); });
}


/* La politique de securite (style-src 'self') bloque les attributs style ecrits dans le HTML,
   mais pas le CSSOM : les gabarits posent data-st, qu'on recopie ici dans element.style. */
/*
 * Seules les proprietes que l'interface pose elle-meme passent : sans cette
 * liste, une injection HTML future aurait obtenu du CSS libre (fausse fenetre
 * plein ecran, image distante pour pister le joueur).
 */
const ST_PERMIS = new Set(['--logo', '--tb', '--ts', '--ta', '--tg', 'width', 'background-image']);
const ST_IMAGE = /^url\((['"]?)img\/[\w.-]+\1\)$/;
function poserStyles(racine) {
  const els = racine.querySelectorAll ? racine.querySelectorAll('[data-st]') : [];
  for (const el of [racine, ...els]) {
    if (!el.dataset?.st) continue;
    for (const decl of el.dataset.st.split(';')) {
      const i = decl.indexOf(':');
      if (i < 0) continue;
      const prop = decl.slice(0, i).trim();
      const val = decl.slice(i + 1).trim();
      if (!ST_PERMIS.has(prop)) continue;
      if (/url\(/i.test(val) ? !(prop === 'background-image' && ST_IMAGE.test(val)) : /[\\]|expression|@import/i.test(val)) continue;
      el.style.setProperty(prop, val);
    }
    delete el.dataset.st;
  }
}
poserStyles(document.body);
new MutationObserver((muts) => {
  for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) poserStyles(n);
}).observe(document.body, { childList: true, subtree: true });


/* ------------------------------------------- general : zone de notification */

async function renderGeneralExtra() {
  const box = $('generalExtra');
  if (!box) return;
  const r = await api.getSettings?.().catch(() => null) || {};
  box.innerHTML = `
    ${ligneReglage(MAC ? 'Garder dans la barre des menus' : 'Garder dans la zone de notification', '', interrupteur('gZone', r.zone))}
    ${ligneReglage(WINDOWS ? 'Démarrer avec Windows' : 'Démarrer avec la session', '', interrupteur('gDemarrage', r.demarrage))}`;
  $('gZone').onchange = async (e) => { await api.setSettings({ zone: e.target.checked, ...(e.target.checked ? {} : { demarrage: false }) }); renderGeneralExtra(); };
  $('gDemarrage').onchange = async (e) => { await api.setSettings({ demarrage: e.target.checked }); renderGeneralExtra(); };
}

/* Vue a ouvrir depuis une notification (Windows, zone de notification). */
function ouvrirVue(v) {
  if (!v) return;
  if (v.vue === 'amis' || v.vue === 'messages') showFriends();
  else if (v.vue === 'majs') toggleSettings(true, 'majs');
  else if (v.instance) select(v.instance);
}
api.onNotifOpen?.((v) => ouvrirVue(v));


/* ------------------------------------------------- incident des services */

function renderIncident(e) {
  const bar = $('incident');
  if (!bar) return;
  const i = e?.incident || (e && e.joignable === false ? { niveau: 'alerte', titre: 'HUB injoignable' } : null);
  bar.hidden = !i;
  if (!i) return;
  bar.className = `incident ${i.niveau}`;
  bar.replaceChildren();
  const b = document.createElement('b');
  b.textContent = i.titre;
  bar.append(b);
  if (i.texte) { const t = document.createElement('span'); t.textContent = i.texte; bar.append(t); }
  bar.dataset.genre = e?.incident ? 'annonce' : 'coupure';
  if (!e?.incident) {
    const r = document.createElement('button');
    r.className = 'dc-btn';
    r.textContent = 'Réessayer';
    r.onclick = async () => { r.disabled = true; try { await recharger(); renderIncident(await api.hubStatus?.()); } catch { /* toujours coupe */ } finally { r.disabled = false; } };
    bar.append(r);
  }
}
api.hubStatus?.().then(renderIncident).catch(() => {});
api.onHubStatus?.(renderIncident);


/* ------------------------------------------------------------------ compte */

let compteSection = 'profil';
// Teintes connues du launcher : une couleur inconnue venue du HUB retombe sur le gris.
const BADGES = ['gris', 'argent', 'ardoise', 'or', 'emeraude', 'azur', 'rubis', 'amethyste'];
const teinteBadge = (c) => (BADGES.includes(c) ? c : 'gris');
let compteStatut = null;

function showAccount() {
  closeDiscover();
  showDiscover();
  $('discover').hidden = true;
  document.body.classList.remove('vue-decouverte');
  document.body.classList.add('vue-compte');
  $('accountView').hidden = false;
  renderTabs('account');
  renderAccount();
  animateIn($('accountView'));
  // Statut et message du HUB : lus une fois a l'ouverture, sans bloquer l'affichage.
  api.friendsPresence?.({}).then((p) => { compteStatut = p || null; if (!$('accountView').hidden) renderAccount(); }).catch(() => {});
}

function closeAccount() {
  if (!document.body.classList.contains('vue-compte')) return;
  document.body.classList.remove('vue-compte');
  $('accountView').hidden = true;
}

function renderAccount() {
  const box = $('accountView');
  if (!box) return;
  const p = state.profile || {};
  const inst = state.instances || [];
  const total = inst.reduce((t, i) => t + (i.playtime || 0), 0);
  const parties = inst.reduce((t, i) => t + (i.stats?.sessions || 0), 0);
  const record = Math.max(0, ...inst.map((i) => i.stats?.record || 0));
  const prefere = inst.filter((i) => i.playtime).sort((a, b) => b.playtime - a.playtime)[0];
  const st = compteStatut || {};
  const mode = st.mode || 'online';
  const ic = (d) => `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const SECTIONS = [
    ['profil', 'Profil', '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'],
    ['connexions', 'Connexions', '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'],
    ['confidentialite', 'Confidentialité', '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>'],
  ];
  const tuile = (k, v, icone) => `<div class="cp-tuile"><span>${ic(icone)}${k}</span><b>${esc(v)}</b></div>`;
  let corps = '';
  if (compteSection === 'profil') {
    const avatar = st.avatarUrl || p.avatar;
    // Badges = roles du Discord du HUB que le joueur possede, retenus par le staff.
    const badgesDispo = Array.isArray(st.badgesDisponibles) ? st.badgesDisponibles.filter((b) => b && typeof b.id === 'string' && b.label) : [];
    corps = `<div class="cp-banniere${st.bannerUrl ? ' image' : ''}" id="cpBanniere">
        <div class="cp-ban-acts"><button class="dc-btn cp-mini" id="cpBanImport">${ic('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>')}Importer bannière</button>${st.bannerUrl ? '<button class="dc-btn cp-mini" id="cpBanRetirer">Retirer</button>' : ''}</div></div>
      <div class="cp-ident">
        <div class="cp-avatar">${avatar ? `<img src="${esc(avatar)}" alt="" />` : `<b>${esc((p.username || '?').slice(0, 1).toUpperCase())}</b>`}<i class="cp-pres ${esc(mode)}"></i></div>
        <div class="cp-nom"><h2>${esc(p.username || 'Joueur')}${st.badge ? `<span class="cp-badge b-${teinteBadge(st.badgeColor)}">${esc(st.badge)}</span>` : ''}</h2><span>@${esc(p.username || '')}${st.customStatus ? ` · ${esc(st.customStatus)}` : ''}</span></div>
      </div>
      <div class="cp-tuiles">
        ${tuile('Temps de jeu', tempsDeJeu(total).replace(' de jeu', '') || '0 min', '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')}
        ${tuile('Parties', String(parties), '<path d="M5 3l14 9-14 9z"/>')}
        ${tuile('Plus longue', tempsDeJeu(record).replace(' de jeu', '') || '0 min', '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM17 5h3a3 3 0 0 1-3 4M7 5H4a3 3 0 0 0 3 4"/>')}
        ${tuile('Serveur préféré', prefere?.name || 'Aucun', '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>')}
      </div>
      <div class="cp-carte-avatar"><div><strong>Photo de profil</strong></div><div class="settings-actions">${st.avatarUrl ? '<button class="ghost small" id="cpAvRetirer">Retirer</button>' : ''}<button class="home-btn" id="cpAvImport">${ic('<path d="M3 8h3l2-3h8l2 3h3v12H3z"/><circle cx="12" cy="13" r="4"/>')}Importer avatar</button></div></div>
      <input type="file" id="cpFichier" accept="image/png,image/jpeg,image/webp,image/gif" hidden />
      <div class="cp-champs">
        <div class="cp-champ"><span>Statut</span><div class="seg" id="cpMode" role="group" aria-label="Statut">${[['online', 'En ligne'], ['away', 'Absent'], ['dnd', 'Ne pas déranger'], ['invisible', 'Invisible']].map(([k, l]) => `<button data-v="${k}" aria-pressed="${mode === k}">${l}</button>`).join('')}</div></div>
        <label class="cp-champ"><span>Statut personnalisé</span><input id="cpStatut" maxlength="80" value="${esc(st.customStatus || '')}" placeholder="Que fais-tu en ce moment ?" /></label>
        <div class="cp-champ cp-large"><span>Badge</span>${badgesDispo.length
          ? `<div class="cp-badges" id="cpBadges">${badgesDispo.map((b) => `<button class="cp-badge b-${teinteBadge(b.color)}" data-v="${esc(b.id)}" aria-pressed="${st.badgeId === b.id}">${esc(b.label)}</button>`).join('')}<button class="cp-badge cp-aucun" data-v="" aria-pressed="${!st.badgeId}">Aucun</button></div>`
          : '<p class="cp-sans-badge">Aucun badge</p>'}</div>
        <label class="cp-champ cp-large"><span>Bio <em id="cpBioN">${(st.bio || '').length}/160</em></span><textarea id="cpBio" maxlength="160" rows="3" placeholder="Quelques mots sur toi">${esc(st.bio || '')}</textarea></label>
      </div>
      <div class="cp-actions"><span class="cp-note" id="cpNote"></span><button class="home-btn" id="cpSave">Enregistrer</button></div>`;
  } else if (compteSection === 'connexions') {
    const comptes = state.accounts || [];
    corps = `<h3 class="jeu-titre">Connexions</h3>
      <div class="settings-card"><div><strong>Discord</strong><p>${esc(p.username || '')}</p></div><span class="pill ok">Lié</span></div>
      ${comptes.map((a) => `<div class="settings-card"><div><strong>${esc(a.username || a.name || 'Compte')}</strong><p>${esc(TYPES[a.type] || 'compte')}</p></div></div>`).join('')}
      <div class="settings-actions end"><button class="ghost small" id="cpComptes">Gérer les comptes de jeu</button></div>`;
  } else {
    corps = `<h3 class="jeu-titre">Confidentialité</h3>
      <div class="settings-card"><div><strong>Demandes d’amis</strong></div><div class="seg" id="cpDemandes">${[['everyone', 'Tout le monde'], ['fof', 'Amis d’amis'], ['nobody', 'Personne']].map(([k, l]) => `<button data-v="${k}" aria-pressed="${((st.privacy?.friendRequests ?? st.friendRequests) || 'everyone') === k}">${l}</button>`).join('')}</div></div>
      <div class="settings-card"><div><strong>Invitations de groupe</strong></div><div class="seg" id="cpInvit">${[['ask', 'Me demander'], ['friends', 'Accepter mes amis'], ['nobody', 'Tout refuser']].map(([k, l]) => `<button data-v="${k}" aria-pressed="${((st.privacy?.groupInvites ?? st.groupInvites) || 'ask') === k}">${l}</button>`).join('')}</div></div>`;
  }
  box.innerHTML = `<header class="page-head"><div><h1 class="page-title">Compte</h1></div><button class="dc-btn cp-sortir" id="cpLogout">${ic('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>')}Se déconnecter</button></header>
    <div class="cp-grille"><nav class="jeu-nav">${SECTIONS.map(([k, l, d]) => `<button data-s="${k}" aria-current="${k === compteSection}">${ic(d)}${l}</button>`).join('')}</nav>
    <div class="panel cp-panel ${compteSection === 'profil' ? 'cp-profil' : 'jeu-panel'}">${corps}</div></div>`;

  for (const b of box.querySelectorAll('.jeu-nav [data-s]')) b.onclick = () => { compteSection = b.dataset.s; renderAccount(); };
  $('cpLogout').onclick = async () => {
    const b = $('cpLogout');
    if (b.dataset.arme !== '1') { b.dataset.arme = '1'; b.lastChild.textContent = 'Confirmer'; return; }
    await api.logout(); closeAccount(); state = await api.getState(); renderSession();
  };
  if ($('cpComptes')) $('cpComptes').onclick = () => toggleSettings(true, 'comptes');
  const changer = async (patch) => {
    try { compteStatut = { ...compteStatut, ...(await api.friendsPresence(patch)) }; } catch (e) { if ($('cpNote')) $('cpNote').textContent = clean(e.message); return false; }
    return true;
  };
  for (const b of box.querySelectorAll('#cpMode button')) b.onclick = async () => { if (await changer({ mode: b.dataset.v })) { compteStatut = { ...compteStatut, mode: b.dataset.v }; renderAccount(); } };
  if ($('cpSave')) $('cpSave').onclick = async () => {
    const v = $('cpStatut').value.trim();
    const bio = $('cpBio').value.trim();
    const patch = { customStatus: v || null, bio: bio || null };
    // Le badge n'est envoye que s'il change : le HUB reverifie le role a chaque envoi.
    const choisi = box.querySelector('#cpBadges [aria-pressed="true"]');
    if (choisi && (choisi.dataset.v || null) !== (st.badgeId || null)) patch.badge = choisi.dataset.v || null;
    // La reponse du HUB porte deja le libelle et la couleur du badge : on ne garde du patch que les textes.
    if (await changer(patch)) { compteStatut = { ...compteStatut, customStatus: patch.customStatus, bio: patch.bio }; renderAccount(); $('cpNote').textContent = 'Enregistré'; }
  };
  for (const b of box.querySelectorAll('#cpBadges button')) b.onclick = () => { for (const x of box.querySelectorAll('#cpBadges button')) x.setAttribute('aria-pressed', String(x === b)); };
  if ($('cpBio')) $('cpBio').oninput = (e) => { $('cpBioN').textContent = `${e.target.value.length}/160`; };
  if (st.bannerUrl && $('cpBanniere')) $('cpBanniere').style.setProperty('--ban', `url("${st.bannerUrl}")`);
  // Avatar et banniere : le fichier est lu ici, le HUB le recadre et le reencode.
  let genre = null;
  const importer = (k) => { genre = k; $('cpFichier').value = ''; $('cpFichier').click(); };
  const envoyerImage = async (k, data) => {
    if ($('cpNote')) $('cpNote').textContent = data ? 'Envoi…' : '';
    try {
      const r = await api.profileImage(k, data);
      compteStatut = { ...compteStatut, ...(r || {}) };
      renderAccount();
    } catch (e) { if ($('cpNote')) $('cpNote').textContent = clean(e.message); }
  };
  if ($('cpFichier')) $('cpFichier').onchange = () => {
    const f = $('cpFichier').files?.[0];
    if (!f || !genre) return;
    if (f.size > 8 * 1024 * 1024) { $('cpNote').textContent = 'Image trop lourde (8 Mo au plus)'; return; }
    const lecteur = new FileReader();
    lecteur.onload = () => envoyerImage(genre, lecteur.result);
    lecteur.readAsDataURL(f);
  };
  if ($('cpAvImport')) $('cpAvImport').onclick = () => importer('avatar');
  if ($('cpBanImport')) $('cpBanImport').onclick = () => importer('banner');
  if ($('cpAvRetirer')) $('cpAvRetirer').onclick = () => envoyerImage('avatar', null);
  if ($('cpBanRetirer')) $('cpBanRetirer').onclick = () => envoyerImage('banner', null);
  for (const [id, cle] of [['cpDemandes', 'friendRequests'], ['cpInvit', 'groupInvites']]) {
    for (const b of box.querySelectorAll(`#${id} button`)) b.onclick = async () => { if (await changer({ [cle]: b.dataset.v })) { compteStatut = { ...compteStatut, [cle]: b.dataset.v, privacy: { ...compteStatut?.privacy, [cle]: b.dataset.v } }; renderAccount(); } };
  }
}


/* La fenetre elle-meme ne defile jamais : seules les zones internes le font. */
addEventListener('scroll', () => { if (scrollX || scrollY) scrollTo(0, 0); });
document.documentElement.addEventListener('scroll', () => { document.documentElement.scrollTop = 0; });


/* ------------------------------------------------- fenetres, menus et clavier */

/**
 * Une fenetre ouverte rend le reste inerte : Tab y reste, et le focus revient
 * ou il etait a la fermeture. Un seul gestionnaire pour toutes, il suit leur
 * attribut hidden ; les fonctions qui les ouvrent n'ont rien a savoir de lui.
 * De la moins a la plus haute a l'ecran.
 */
const FENETRES = ['#mods:not(.inline)', '#logs', '#reader', '#palette', '#whatsNew', '#onb', '.edition-layer', '#tour'];
const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]';
const fenetresOuvertes = () => FENETRES.flatMap((f) => [...document.querySelectorAll(f)]).filter((el) => !el.hidden);
function fenetreActive() { return fenetresOuvertes().pop() || null; }

let fenetreVue = null;
let retourFocus = null;
let dernierFocus = null;
document.addEventListener('focusin', (e) => { if (!e.target.closest(FENETRES.join(','))) dernierFocus = e.target; });

function suivreFenetres() {
  const f = fenetreActive();
  if (f === fenetreVue) return;
  if (f && !fenetreVue) retourFocus = dernierFocus;
  fenetreVue = f;
  for (const el of [$('viewApp'), $('updateBar'), $('btnSearch'), $('btnBell'), $('btnDrawer'), $('btnAccount')]) el.inert = Boolean(f);
  for (const autre of fenetresOuvertes()) autre.inert = autre !== f;
  if (f) {
    f.inert = false;
    if (!f.contains(document.activeElement)) {
      // Le premier controle utile ; la croix de fermeture seulement faute de mieux.
      const liste = [...f.querySelectorAll(FOCUSABLE)].filter((x) => x.getClientRects().length);
      (liste.find((x) => !/fermer/i.test(x.getAttribute('aria-label') || '')) || liste[0])?.focus();
    }
    return;
  }
  const cible = retourFocus?.isConnected && retourFocus.getClientRects().length ? retourFocus : document.querySelector('.stage h1');
  retourFocus = null;
  // L'element actif peut etre celui, deja masque, de la fenetre qui se ferme : il ne compte pas.
  const actif = document.activeElement;
  if (!cible || (actif && actif !== document.body && actif.getClientRects().length)) return;
  if (cible.tagName === 'H1') cible.tabIndex = -1;
  cible.focus({ preventScroll: true });
}
new MutationObserver(suivreFenetres).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class'] });

/* Menus : les fleches passent d'une entree a l'autre, comme partout ailleurs. */
document.addEventListener('keydown', (e) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const menu = e.target.closest?.('[role="menu"], .settings-nav, .nav-list');
  if (!menu || e.target.matches('input, select, textarea')) return;
  const liste = [...menu.querySelectorAll('button:not(:disabled)')].filter((b) => b.getClientRects().length);
  const n = liste.indexOf(document.activeElement);
  if (n < 0) return;
  e.preventDefault();
  const vers = { ArrowDown: n + 1, ArrowUp: n - 1, Home: 0, End: liste.length - 1 }[e.key];
  liste[(vers + liste.length) % liste.length].focus();
});

/* Un reglage pose dans une ligne prend le nom de cette ligne : le titre est a cote, pas dans le libelle. */
function nommer(racine) {
  for (const champ of racine.querySelectorAll?.('.settings-card input, .settings-card .seg') || []) {
    if (champ.hasAttribute('aria-label') || champ.closest('.color-row, .range-row')) continue;
    const titre = champ.closest('.settings-card')?.querySelector('strong')?.textContent?.trim();
    if (!titre) continue;
    champ.setAttribute('aria-label', titre);
    if (champ.classList.contains('seg')) champ.setAttribute('role', 'group');
  }
}
nommer(document);
new MutationObserver((muts) => { if (muts.some((m) => m.addedNodes.length)) nommer(document); }).observe(document.querySelector('.stage'), { childList: true, subtree: true });
