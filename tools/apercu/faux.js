'use strict';
/*
 * API factice du launcher, pour regarder l'interface dans un navigateur.
 * Tout est invente. L'etat voulu se choisit dans l'adresse : ?s=<scenario>
 * (liste dans SCENARIOS, plus bas). Le stockage local est remis a zero a
 * chaque ouverture, sauf avec &garde=1.
 */
(() => {
  const q = new URLSearchParams(location.search);
  const S = q.get('s') || 'nominal';
  const est = (...noms) => noms.includes(S);
  const now = Date.now();
  const iso = (min) => new Date(now - min * 60e3).toISOString();
  const JOUR = 864e5;
  const attendre = (ms, v) => new Promise((ok) => setTimeout(() => ok(v), ms));
  const jamais = () => new Promise(() => {});

  const SCENARIOS = ['nominal', 'deconnecte', 'appairage', 'code', 'connexion-erreur', 'demarrage', 'accueil-guide', 'premier-serveur', 'sans-compte', 'chargement', 'hors-ligne', 'injoignable', 'aucun-acces', 'reconnecter', 'installation', 'calage', 'demarrage-jeu', 'en-jeu', 'installe', 'plantage', 'lancement-refuse', 'maj-launcher', 'nouveautes', 'beaucoup', 'incident', 'amis-vide', 'amis-erreur', 'sans-actus'];
  window.__scenarios = SCENARIOS;

  /* ---------- Preferences */
  if (!q.has('garde')) {
    localStorage.clear();
    if (!est('accueil-guide')) localStorage.setItem('hub.accueilFait', 'true');
    if (q.get('theme') || q.get('zoom')) localStorage.setItem('hub.theme', JSON.stringify({ preset: q.get('theme') || 'hub', texte: Number(q.get('zoom')) || 100 }));
    if (!est('nouveautes')) localStorage.setItem('hub.notesVues', JSON.stringify({ elysium: 99, everglades: 99 }));
    if (est('nominal', 'beaucoup')) localStorage.setItem('hub.favoris', JSON.stringify(['everglades']));
  }

  /* ---------- Serveurs */
  const joueur = { uuid: '0a1b2c3d4e5f60718293a4b5c6d7e8f9', username: 'Camille_RP', type: 'microsoft' };
  const sansCompte = est('sans-compte', 'premier-serveur');
  const inst = (o) => ({
    private: false, loader: '0.19.5', mode: 'microsoft', status: null, titleImage: null, gradient: null, server: null, background: null,
    player: sansCompte ? null : joueur, installedBuild: o.installed ? o.build : null, changes: [], playing: null, playtime: 0, stats: null, description: '', ...o,
  });
  const neuf = sansCompte || est('accueil-guide');
  let instances = [
    inst({ id: 'everglades', name: 'Everglades', tagline: 'Civilisation', accent: '#6fb287', minecraft: '26.2', server: { host: 'mc.exemple.test' }, background: 'img/everglades-fond.jpg', logo: 'img/everglades-logo.png',
      summary: 'Bâtis une civilisation au cœur des marais.', description: 'Une civilisation à bâtir au cœur des marais, entre clans, commerce et créatures.',
      installed: !neuf, build: 14, lastPlayed: neuf ? null : now - JOUR, playtime: neuf ? 0 : 18.5 * 36e5, stats: { sessions: 23, record: 3.4 * 36e5 },
      changes: [{ build: 14, note: 'Voxy revient, activé par défaut.\nLes feuilles se traversent.\nNouveau bouton Flashback dans le menu Échap.', at: iso(60 * 24 * 6) }, { build: 13, note: 'Écran de chargement aux couleurs d’Everglades.\nCorrectifs de la carte.', at: iso(60 * 24 * 12) }] }),
    inst({ id: 'elysium', name: 'Elysium', tagline: 'Ville RP moderne', accent: '#3d9bff', minecraft: '26.2', server: { host: 'elysium.exemple.test' }, background: 'img/elysium-fond.png', logo: 'img/elysium-logo.png',
      description: 'Une ville moderne : emplois, entreprises, police et vie de quartier.', installed: !neuf, build: 31, installedBuild: neuf ? null : 30, lastPlayed: neuf ? null : now - 3 * JOUR, playtime: neuf ? 0 : 64 * 36e5, stats: { sessions: 88, record: 6 * 36e5 },
      changes: [{ build: 31, note: 'Nouveau quartier des Docks.\nTéléphones : messagerie de groupe.', at: iso(60 * 20) }] }),
    inst({ id: 'lastlife', name: 'LastLife', tagline: 'Cité 8', accent: '#d13b3b', minecraft: '26.3', background: 'img/lastlife-fond.jpg', logo: 'img/lastlife-logo.jpg', description: 'Survie sous occupation, dans la Cité 8.', installed: false, build: 6, playing: 12 }),
    inst({ id: 'metro', name: 'Métro', tagline: 'Fin de ligne', accent: '#9aa7b8', minecraft: '26.2', logo: 'img/metro-logo.png', description: 'La vie dans les tunnels, après la surface.', installed: false, build: 3, playing: 4, private: true, status: { label: 'Bientôt', tone: 'warn', detail: 'Ouverture en janvier' } }),
  ];
  if (est('beaucoup')) {
    ['Valombre', 'Terres du Nord', 'Port-Écume', 'Nouvelle Carthage', 'Les Hauts de Brume', 'Saint-Alban', 'Kaer Morn'].forEach((name, k) => instances.push(inst({
      id: `s${k}`, name, tagline: ['Médiéval', 'Exploration', 'Piraterie', 'Antiquité', 'Fantastique', 'Ville RP', 'Médiéval fantastique'][k], accent: ['#b38b59', '#7fb4d6', '#3aa5c9', '#d39a4a', '#9a7fd6', '#d67f9f', '#7a8f5a'][k],
      minecraft: '26.2', logo: null, installed: k < 5, build: k + 2, playtime: k * 2.3e7, lastPlayed: k < 5 ? now - (k + 4) * JOUR : null, playing: k * 5 })));
  }
  if (est('chargement', 'injoignable', 'aucun-acces', 'reconnecter')) instances = [];

  const etat = {
    version: '0.3.0', selected: null, hubLinked: !est('reconnecter'), ram: { max: 6 }, totalRamGb: 16, discordPresence: true,
    instancesSource: est('chargement') ? 'pending' : est('injoignable') ? 'none' : est('hors-ligne') ? 'cache' : 'hub',
    whatsNew: est('nouveautes') ? [{ version: '0.3.0', items: ['Launcher plus léger, même interface.', 'Mises à jour plus rapides.'] }] : null,
    social: [{ icon: 'discord', label: 'Discord du HUB', url: 'https://discord.gg/exemple' }, { icon: 'globe', label: 'hubdurp.fr', url: 'https://hubdurp.fr' }],
    hubSite: 'https://hubdurp.fr', hubDiscord: 'https://discord.gg/exemple', news: [], update: null, authMode: 'hub', microsoftEnabled: true,
    loggedIn: !est('deconnecte', 'appairage', 'code', 'connexion-erreur'),
    profile: { username: 'Camille', avatar: null }, account: sansCompte ? null : joueur, accounts: sansCompte ? [] : [{ ...joueur, active: true }, ...(est('nominal') ? [{ uuid: 'f'.repeat(32), username: 'Camille_Bis', type: 'microsoft', active: false, needsLogin: true }] : [])],
    instances,
  };

  const actus = est('sans-actus', 'injoignable') ? [] : [
    { id: 'n1', instance: 'elysium', kind: 'mise-a-jour', title: 'Le quartier des Docks ouvre ses portes', body: 'Entrepôts, bar de nuit et capitainerie.\n\nLes entreprises peuvent déposer une demande de local dès ce soir.', date: iso(60 * 20), image: 'img/elysium-fond.png', url: 'https://hubdurp.fr' },
    { id: 'n2', instance: 'everglades', kind: 'evenement', title: 'Grande chasse des marais samedi à 21 h', body: 'Rendez-vous au ponton nord.', date: iso(60 * 30), image: 'img/everglades-fond.jpg', url: null },
    { id: 'n3', instance: null, kind: 'annonce', title: 'Le HUB recrute des modérateurs', body: 'Candidatures ouvertes jusqu’à dimanche.', date: iso(60 * 80), image: null, url: 'https://hubdurp.fr' },
    { id: 'n4', instance: 'lastlife', kind: 'ouverture', title: 'La Cité 8 accueille ses premiers habitants', body: 'Le serveur est ouvert.', date: iso(60 * 200), image: 'img/lastlife-fond.jpg', url: null },
    { id: 'n5', instance: 'everglades', kind: 'mise-a-jour', title: 'Carte retravaillée', body: 'Nouveaux chemins.', date: iso(60 * 400), image: null, url: null },
    { id: 'n6', instance: null, kind: 'annonce', title: 'Maintenance terminée', body: '', date: iso(60 * 900), image: null, url: null },
  ];

  /* ---------- Evenements : les abonnes sont gardes, un scenario les rejoue */
  const abonnes = {};
  const sur = (nom) => (cb) => { (abonnes[nom] ||= []).push(cb); return () => {}; };
  const emettre = (nom, v) => { for (const cb of abonnes[nom] || []) cb(v); };
  window.__emettre = emettre;

  const PROGRES = { instance: 'lastlife', index: 2, percent: 46, label: 'Téléchargement des ressources', speed: 11.4e6, remaining: 95, files: { done: 1804, total: 5147 }, current: [{ name: 'minecraft/sounds/ambient/cave.ogg', size: 9e5, got: 4e5 }, { name: 'libraries/lwjgl-3.4.jar', size: 4e6, got: 3.2e6 }], recent: ['assets/lang/fr_fr.json', 'fabric-loader-0.19.5.jar'] };
  const GUIDE = { title: 'Le jeu manque de mémoire', text: 'Minecraft a demandé plus de mémoire que les 4 Go prévus. Passe à 6 Go et relance.', action: 'plus_ram' };
  const jouer = async (o) => {
    if (est('lancement-refuse')) { await attendre(300); return { ok: false, guide: { title: 'Le HUB ne répond pas', text: 'Vérifie ta connexion puis réessaie.', action: 'reessayer' } }; }
    if (est('installation', 'calage')) { for (let k = 0; k < 14; k += 1) setTimeout(() => emettre('progress', { ...PROGRES, instance: o.id, speed: 8e6 + 4e6 * Math.sin(k), percent: 40 + k * 0.5, stalled: est('calage') && k > 10 }), 60 * k); return jamais(); }
    if (est('installe')) { await attendre(150); return { ok: true, installed: true }; }
    if (est('demarrage-jeu', 'en-jeu', 'plantage')) {
      emettre('game', { type: 'started', instance: o.id, pid: 1 });
      if (est('demarrage-jeu')) return { ok: true };
      setTimeout(() => {
        emettre('game', { type: 'window', instance: o.id, since: now - 47 * 60e3 });
        for (let k = 0; k < 40; k += 1) emettre('game', { type: 'telemetry', instance: o.id, cpu: Math.round(38 + 14 * Math.sin(k / 3)), ram: (3.4 + 0.5 * Math.sin(k / 6)) * 1024 ** 3, ramMax: 6 * 1024 ** 3 });
        emettre('game', { type: 'console', text: '[21:04:11] [Render thread/INFO]: Chargement des ressources\n[21:04:15] [Render thread/WARN]: Son manquant : ambient/pluie\n[21:04:18] [Server thread/INFO]: Connexion établie' });
        if (est('plantage')) setTimeout(() => emettre('game', { type: 'crash', instance: o.id, guide: GUIDE, report: 'java.lang.OutOfMemoryError: Java heap space\n  at net.minecraft.client.main.Main.main(Main.java)', playtime: 19 * 36e5 }), 60);
      }, 60);
      return { ok: true };
    }
    // Parcours complet et accelere : installation, puis partie.
    const E = ['Lecture du serveur', 'Minecraft', 'Ressources du jeu', 'Java', 'Mods du serveur'];
    for (let k = 0; k < 5; k += 1) for (let p = 0; p <= 100; p += 10) { await attendre(45); emettre('progress', { ...PROGRES, instance: o.id, index: k, percent: p, label: E[k] }); }
    if (o.repair) return { ok: true, repaired: true, bilan: { remplaces: 2, gardes: 4 } };
    const posee = etat.instances.find((i) => i.id === o.id);
    if (posee) Object.assign(posee, { installed: true, installedBuild: posee.build });
    if (o.only) return { ok: true, installed: true };
    emettre('game', { type: 'started', instance: o.id, pid: 1 });
    setTimeout(() => emettre('game', { type: 'window', instance: o.id, since: Date.now() }), 1500);
    return { ok: true };
  };

  /* ---------- Amis et messages */
  const amis = [
    { id: 'u1', name: 'Maël', username: 'mael', minecraft: 'Mael_', status: 'online', customStatus: null, friendsSince: '2026-06-02', bio: 'Bâtisseur des marais.', badge: 'Modélisateur', badgeColor: 'or', lastSeenAt: iso(0), playing: { instance: 'everglades', name: 'Everglades', since: iso(52), joinable: true } },
    { id: 'u2', name: 'Inès', username: 'ines', minecraft: 'Ines', status: 'away', customStatus: 'Pause café', friendsSince: '2026-09-14', badge: 'Développeur', badgeColor: 'azur', lastSeenAt: iso(1), playing: null },
    { id: 'u3', name: 'Tao', username: 'tao', minecraft: 'TaoRP', status: 'offline', customStatus: null, friendsSince: '2026-10-01', lastSeenAt: iso(180), playing: null },
  ];
  const messages = [
    { id: 1, authorId: 'u1', kind: 'text', text: 'Salut ! Tu passes ce soir sur **Everglades** ?', createdAt: iso(60 * 26), reactions: [] },
    { id: 2, authorId: 'moi', kind: 'text', text: 'Oui, vers 21 h.', createdAt: iso(60 * 26 - 2), reactions: [{ e: '👍', n: 1, me: false, users: ['u1'] }] },
    { id: 3, authorId: 'u1', kind: 'text', text: 'On a fini le pont.', createdAt: iso(42), images: [{ url: 'img/everglades-fond.jpg', thumb: 'img/everglades-fond.jpg', w: 1920, h: 1080 }], reactions: [{ e: '🔥', n: 2, me: true, users: ['moi', 'u1'] }] },
    { id: 4, authorId: 'u1', kind: 'text', text: null, card: { type: 'game', instance: 'everglades', name: 'Everglades', joinable: true }, createdAt: iso(5), reactions: [] },
    { id: 5, authorId: 'moi', kind: 'text', text: 'J’arrive !', createdAt: iso(2), reactions: [] },
  ];
  const vide = est('amis-vide');
  const membres = [{ id: 'moi', name: 'Camille' }, { id: 'u1', name: 'Maël' }, { id: 'u2', name: 'Inès' }];
  const conversations = vide ? [] : [
    { id: 'c1direct000', kind: 'direct', friendId: 'u1', with: { id: 'u1', name: 'Maël' }, unread: 0, last: { kind: 'text', authorId: 'moi', text: 'J’arrive !' }, lastMessageAt: iso(2), createdAt: iso(9999) },
    { id: 'g1groupe0000', kind: 'group', name: 'Docks', logo: { icon: 'ancre', color: '#3aa5c9', image: null }, ownerId: 'moi', unread: 2, last: { kind: 'text', authorId: 'u2', text: 'On se retrouve où ?' }, lastMessageAt: iso(12), createdAt: iso(500), members: membres, pending: [] },
  ];
  const profil = { mode: 'online', customStatus: null, bio: 'Bâtisseuse à Everglades.', bannerUrl: null, badgeId: 'b1', badge: 'Développeur', badgeColor: 'azur', badgesDisponibles: [{ id: 'b1', label: 'Développeur', color: 'azur' }, { id: 'b2', label: 'Modélisateur', color: 'or' }] };
  const ok = (v) => () => Promise.resolve(v);

  const base = {
    getState: async (o) => { if (est('demarrage')) return jamais(); if (est('chargement') && !o?.fast) return jamais(); return JSON.parse(JSON.stringify(etat)); },
    instanceStatus: async (id) => { await attendre(120); return est('hors-ligne') ? null : id === 'everglades' ? { online: 42, max: 120, latency: 24 } : { online: 87, max: 200, latency: 31 }; },
    instancesPlaying: ok(Object.fromEntries(instances.filter((i) => typeof i.playing === 'number').map((i) => [i.id, i.playing]))),
    instanceSize: ok(1.4e9), instanceDisk: ok(2.25e9), listNews: async () => ({ items: actus, source: est('hors-ligne') ? 'cache' : 'hub' }),
    getSettings: ok({ concurrency: 10, speedLimit: 0, updateEvery: 30, autoUpdate: true, zone: true, demarrage: false, dataDir: 'C:\\Users\\camille\\AppData\\Roaming\\.launcher-hub-du-rp', dataDirDefaut: true }),
    setSettings: async (p) => p, setRam: async (r) => r, setDiscordPresence: async (v) => v,
    hubStatus: ok({ joignable: !est('injoignable', 'hors-ligne'), incident: est('incident') ? { niveau: 'alerte', titre: 'Connexions au HUB perturbées', texte: 'Retour prévu vers 21 h' } : null }),
    hardware: ok({ cpu: 'AMD Ryzen 5 5600', threads: 12, ramGb: 16, gpu: 'NVIDIA GeForce RTX 3060', integrated: false, freeGb: 182 }),
    gameSettings: ok({ renderDistance: 12, simulationDistance: 8, maxFps: 120, fullscreen: false, gc: 'g1', surLancement: 'reduire', preset: 'equilibre' }), setGameSettings: async (p) => ({ renderDistance: 12, simulationDistance: 8, maxFps: 120, fullscreen: false, gc: 'g1', surLancement: 'reduire', preset: 'equilibre', ...p }),
    loginHub: async (o) => {
      await attendre(200);
      if (est('connexion-erreur')) throw new Error('Le HUB ne répond pas. Vérifie ta connexion puis réessaie.');
      emettre('pairing', o?.fallback ? { mode: 'code', code: 'K7P2QX', url: 'hubdurp.fr/launcher' } : { mode: 'loopback' });
      return jamais();
    },
    loginMicrosoft: async () => { emettre('authcode', { code: 'H4XK9TQZ', url: 'https://microsoft.com/link' }); return jamais(); },
    cancelPairing: ok(null), logout: async () => { etat.loggedIn = false; },
    play: jouer, stopGame: async () => emettre('game', { type: 'exit', code: 0, instance: 'everglades' }), gameActivity: ok(null), selectInstance: ok(true),
    modsView: ok({ name: 'Everglades', optional: [{ key: 'voxy', name: 'Voxy', version: '0.2.19', description: 'Affiche le paysage très loin.', enabled: true, default: true }, { key: 'iris', name: 'Iris', version: '1.9', enabled: true, default: true }, { key: 'flashback', name: 'Flashback', enabled: false, default: false }], custom: [{ file: 'zoomify.jar', name: 'Zoomify', version: '2.14', enabled: true }], allowCustom: true }),
    packsView: async (id, kind) => ({ kind, iris: true, packs: kind === 'shaders' ? [] : [{ file: 'faithful.zip', name: 'Faithful 32x', size: 2.1e7 }] }),
    modUpdates: ok([]), packSources: ok([]), optionSources: ok([]),
    listLogs: ok([{ key: 'jeu', label: 'Jeu', at: now }, { key: 'launcher', label: 'Launcher', at: now }]), readLog: ok({ text: '[21:04:11] [Render thread/INFO]: Démarrage\n[21:04:15] [Render thread/WARN]: Son manquant\n[21:04:18] [Server thread/ERROR]: Connexion perdue\n  at exemple.Classe', size: 41200, truncated: false }),
    runDiagnostic: async () => { await attendre(250); return { report: 'rapport', items: [{ section: 'Réseau', label: 'HUB', status: 'ok', detail: 'Répond en 41 ms' }, { section: 'Réseau', label: 'Mojang', status: 'ok', detail: 'Répond en 60 ms' }, { section: 'Comptes', label: 'Compte Minecraft', status: 'ko', detail: 'Session à renouveler' }, { section: 'Système', label: 'Espace libre', status: 'warn', detail: '3 Go' }, { section: 'Jeu', label: 'Java', status: 'ok', detail: 'Version 25' }] }; },
    checkUpdate: ok({ state: 'latest' }), getUpdate: ok(est('maj-launcher') ? { state: 'ready', version: '0.3.1', notes: ['Démarrage plus rapide.', 'Correction du son des notifications.'] } : null), whatsNewSeen: ok(null),
    friendsSnapshot: async () => { if (est('amis-erreur')) throw new Error('Le HUB ne répond pas.'); return { me: { id: 'moi', name: 'Camille', mode: 'online', customStatus: null }, friends: vide ? [] : amis, incoming: vide ? [] : [{ id: 'r1', user: { id: 'u4', name: 'Sélène', username: 'selene', minecraft: 'Selene' }, createdAt: iso(30) }], outgoing: [] }; },
    friendsSuggestions: ok(vide ? [] : [{ id: 'u5', name: 'Thorgal', username: 'thorgal', minecraft: 'Thorgal', commun: 2 }]), friendsSearch: ok([{ id: 'u5', name: 'Thorgal', username: 'thorgal', minecraft: 'Thorgal' }]),
    friendsPresence: async (p) => Object.assign(profil, p),
    chatSync: async (o) => { if (est('amis-erreur')) throw new Error('Le HUB ne répond pas.'); return { unread: 2, conversations, invites: [], open: o?.open ? { id: o.open, messages: o.since ? messages.filter((m) => m.id > o.since) : messages, changed: [], users: {}, more: false, rev: 1, reads: { u1: 5 }, typing: [] } : null }; },
    chatOlder: ok({ messages: [], users: {}, more: false }), chatOpen: ok('c1direct000'),
    chatPost: async (id, p) => { const m = { id: messages.at(-1).id + 1, authorId: 'moi', kind: 'text', createdAt: new Date().toISOString(), reactions: [], text: p.text }; messages.push(m); return { message: m, users: {} }; },
    playerCard: ok({ relation: 'friend', mutualFriends: { count: 1, users: [{ id: 'u2', name: 'Inès' }] }, mutualServers: [{ instance: 'everglades', name: 'Everglades' }] }),
    chatScreenshots: ok({ instances: [], instance: null, items: [], more: false }), chatMyGame: ok(null),
    pathOf: () => '', showWindow: () => {}, minimize: () => {}, close: () => {}, toggleMaximize: () => {}, toggleFullScreen: () => {},
    onProgress: sur('progress'), onGameEvent: sur('game'), onPairing: sur('pairing'), onAuthCode: sur('authcode'), onUpdate: sur('update'), onHubStatus: sur('hub'), onWindowState: sur('fenetre'), onNotifOpen: sur('notif'), onDataMove: sur('data'),
  };
  window.launcher = new Proxy(base, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' && k !== 'then' ? async () => null : undefined) });

  /* Scenarios qui demandent un geste une fois la page prete. */
  const clic = (sel) => document.querySelector(sel)?.click();
  addEventListener('load', () => setTimeout(() => {
    if (est('appairage', 'connexion-erreur')) clic('#btnDiscord');
    if (est('code')) clic('#btnUseCode');
  }, 150));
})();
