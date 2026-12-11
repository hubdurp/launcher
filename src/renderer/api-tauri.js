'use strict';
/**
 * Pont de la version Tauri : expose le meme `window.launcher` que
 * src/main/preload.js, au-dessus des commandes Rust (src-tauri/src/lib.rs).
 *
 * Injecte par le processus natif avant tout script de la page, comme un
 * preload : l'interface n'a pas a savoir sous quel moteur elle tourne. Sous
 * Electron, ce fichier n'est jamais charge (le preload a deja pose `launcher`).
 *
 * Un canal pas encore porte rend une promesse rejetee au message explicite,
 * pour qu'un oubli se voie tout de suite plutot que de rester muet.
 */
(() => {
  const ORIGINES = ['http://hub.localhost', 'hub://localhost'];
  if (!ORIGINES.includes(location.origin) || window.top !== window || 'launcher' in window) return;
  const T = window.__TAURI_INTERNALS__;
  if (!T) return;

  /*
   * Canaux deja portes, et le nom de leur commande Rust. Les arguments sont
   * nommes comme dans la signature Rust (Tauri les passe par nom).
   */
  const PORTES = {
    'app:state': ['app_state', ['options']],
    'settings:get': ['settings_get', []],
    'game:settings': ['game_settings', []],
    'update:get': ['update_get', []],
    'news:list': ['news_list', []],
    'instances:playing': ['instances_playing', []],
    'game:activity': ['game_activity', []],
    'hub:status': ['hub_status', []],
    'whatsnew:seen': ['whatsnew_seen', []],
    'window:minimize': ['window_minimize', []],
    'window:toggleMaximize': ['window_toggle_maximize', []],
    'window:toggleFullScreen': ['window_toggle_full_screen', []],
    'window:close': ['window_close', []],
    'window:show': ['window_show', ['vue']],
  };

  function appeler(canal, ...valeurs) {
    const porte = PORTES[canal];
    if (!porte) return Promise.reject(new Error(`Pas encore porté : ${canal}`));
    const [commande, noms] = porte;
    const args = {};
    noms.forEach((n, k) => { if (valeurs[k] !== undefined) args[n] = valeurs[k]; });
    return T.invoke(commande, args);
  }

  // `ipcRenderer.send` : sans reponse attendue, une erreur ne doit pas remonter en rejet non traite.
  const envoyer = (canal, ...v) => { appeler(canal, ...v).catch((e) => console.warn(String(e?.message || e))); };

  /** Abonnement a un evenement emis par Rust ; rend de quoi se desabonner, comme `sub()`. */
  function ecouter(evenement, cb) {
    const handler = T.transformCallback((e) => cb(e.payload));
    const id = T.invoke('plugin:event|listen', { event: evenement, target: { kind: 'Any' }, handler });
    return () => { id.then((eventId) => T.invoke('plugin:event|unlisten', { event: evenement, eventId })).catch(() => {}); };
  }

  const i = (canal) => (...v) => appeler(canal, ...v);

  const launcher = {
    getState: (options) => appeler('app:state', options || {}),

    selectInstance: i('instance:select'),
    instanceStatus: i('instance:status'),
    listNews: i('news:list'),
    instancesPlaying: i('instances:playing'),
    instanceSize: i('instance:size'),
    optionSources: i('options:sources'),
    importOptions: i('options:import'),
    modsView: i('mods:view'),
    setOptionalMod: i('mods:optional'),
    addMods: i('mods:add'),
    toggleMod: i('mods:toggle'),
    removeMod: i('mods:remove'),
    openModsFolder: i('mods:folder'),
    modUpdates: i('mods:updates'),
    updateMod: (id, file) => appeler('mods:update', id, file || null),
    packsView: i('packs:view'),
    addPacks: i('packs:add'),
    removePack: i('packs:remove'),
    openPacksFolder: i('packs:folder'),
    packSources: i('packs:sources'),
    packSourceList: i('packs:sourceList'),
    importPacks: i('packs:import'),
    setDiscordPresence: i('settings:discord'),
    getSettings: i('settings:get'),
    gameSettings: i('game:settings'),
    instanceDisk: i('instance:disk'),
    uninstall: i('instance:uninstall'),
    resetVideo: i('game:resetVideo'),
    chooseDataDir: i('data:choose'),
    moveDataDir: i('data:move'),
    onDataMove: (cb) => ecouter('data:move', cb),
    onNotifOpen: (cb) => ecouter('notif:open', cb),
    showWindow: (vue) => envoyer('window:show', vue),
    hubStatus: i('hub:status'),
    onHubStatus: (cb) => ecouter('hub:status', cb),
    pauseInstall: i('install:pause'),
    cancelInstall: i('install:cancel'),
    setGameSettings: i('game:settings:set'),
    setSettings: i('settings:set'),
    hardware: i('system:hardware'),
    whatsNewSeen: i('whatsnew:seen'),
    // Le glisser-deposer passera par l'evenement natif de Tauri (phase 1) :
    // d'ici la, aucun chemin, ce que rend aussi Electron pour un objet qui n'est pas un fichier.
    pathOf: () => '',

    login: i('auth:login'),
    register: i('auth:register'),
    loginHub: (options) => appeler('auth:hub', options || {}),
    cancelPairing: i('auth:cancelPairing'),
    loginMicrosoft: i('auth:microsoft'),
    cancelMicrosoft: i('auth:cancelMicrosoft'),
    selectAccount: i('accounts:select'),
    removeAccount: i('accounts:remove'),
    logout: i('auth:logout'),

    play: i('game:play'),
    stopGame: i('game:stop'),
    gameActivity: i('game:activity'),
    setRam: i('settings:ram'),
    openExternal: i('open:external'),

    onProgress: (cb) => ecouter('game:progress', cb),
    onGameEvent: (cb) => ecouter('game:event', cb),
    onAuthCode: (cb) => ecouter('auth:code', cb),
    onPairing: (cb) => ecouter('auth:pairing', cb),

    minimize: () => envoyer('window:minimize'),
    toggleMaximize: () => envoyer('window:toggleMaximize'),
    toggleFullScreen: () => envoyer('window:toggleFullScreen'),
    onWindowState: (cb) => ecouter('window:state', cb),

    getUpdate: i('update:get'),
    checkUpdate: i('update:check'),
    openGameDir: i('open:gameDir'),
    openDataDir: i('open:dataDir'),
    openLogs: i('open:logs'),
    listLogs: i('logs:list'),
    readLog: i('logs:read'),
    shareLog: i('logs:share'),
    unshareLog: i('logs:unshare'),
    revealLog: i('logs:reveal'),
    runDiagnostic: i('diagnostic:run'),
    copyReport: i('diagnostic:copy'),
    installUpdate: i('update:install'),
    onUpdate: (cb) => ecouter('update:state', cb),
    friendsSnapshot: i('friends:snapshot'),
    friendsSearch: i('friends:search'),
    friendsSuggestions: i('friends:suggestions'),
    friendsRequest: i('friends:request'),
    friendsRespond: i('friends:respond'),
    friendsCancel: i('friends:cancel'),
    friendsRemove: i('friends:remove'),
    friendsPresence: (change) => appeler('friends:presence', change || {}),
    chatPoll: (opts) => appeler('friends:chatPoll', opts || {}),
    chatOpen: i('friends:chatOpen'),
    chatHistory: i('friends:chatHistory'),
    chatSend: i('friends:chatSend'),
    groupCreate: i('friends:groupCreate'),
    groupRename: i('friends:groupRename'),
    groupInvite: i('friends:groupInvite'),
    groupLeave: i('friends:groupLeave'),
    chatSync: (opts) => appeler('chat:poll', opts || {}),
    chatOlder: i('chat:history'),
    chatPost: (id, payload) => appeler('chat:post', id, payload || {}),
    chatImages: (id, items, payload) => appeler('chat:images', id, items, payload || {}),
    chatEdit: i('chat:edit'),
    chatDelete: i('chat:delete'),
    chatReact: i('chat:react'),
    chatTyping: i('chat:typing'),
    chatForward: (toId, fromId, messageId, text) => appeler('chat:forward', toId, fromId, messageId, text ?? ''),
    playerCard: i('chat:player'),
    chatLink: i('chat:link'),
    chatMyGame: i('chat:myGame'),
    chatScreenshots: (instance, limit) => appeler('chat:screenshots', instance || null, limit || null),
    groupRespond: i('chat:groupRespond'),
    groupLook: (id, look) => appeler('chat:groupLook', id, look || {}),
    groupLogo: i('chat:groupLogo'),
    profileImage: (kind, dataUrl) => appeler('chat:profileImage', kind, dataUrl ?? null),
    chooseProfileImage: i('chat:chooseProfileImage'),
    close: () => envoyer('window:close'),
  };

  // Non modifiable par la page, comme l'objet pose par contextBridge.
  Object.defineProperty(window, 'launcher', { value: Object.freeze(launcher), enumerable: true });

  /*
   * Fenetre sans cadre : sous Electron, les zones `-webkit-app-region: drag` de
   * style.css deplacent la fenetre. WebView2 ne les applique pas ici : on lit
   * la propriete calculee et on demande le deplacement au processus natif.
   * Le double-clic agrandit, comme sur une barre de titre Windows.
   */
  const region = (el) => {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      const v = s.getPropertyValue('app-region') || s.getPropertyValue('-webkit-app-region');
      if (v === 'drag') return true;
      if (v === 'no-drag') return false;
    }
    return false;
  };
  addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !region(e.target)) return;
    if (e.detail === 2) envoyer('window:toggleMaximize');
    else T.invoke('window_drag').catch(() => {});
  });
})();
