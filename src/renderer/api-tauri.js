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
    'system:hardware': ['system_hardware', []],
    'data:choose': ['data_choose', []],
    'data:move': ['data_move', ['cible']],
    'update:check': ['update_check', []],
    'update:install': ['update_install', []],
    'news:list': ['news_list', []],
    'instances:playing': ['instances_playing', []],
    'game:activity': ['game_activity', []],
    'hub:status': ['hub_status', []],
    'whatsnew:seen': ['whatsnew_seen', []],
    'instance:select': ['instance_select', ['id']],
    'instance:status': ['instance_status', ['id']],
    'instance:size': ['instance_size', ['id']],
    'instance:disk': ['instance_disk', ['id']],
    'instance:uninstall': ['instance_uninstall', ['id', 'opts']],
    'game:play': ['game_play', ['opts']],
    'install:pause': ['install_pause', ['v']],
    'install:cancel': ['install_cancel', []],
    'settings:set': ['settings_set', ['patch']],
    'game:settings:set': ['game_settings_set', ['patch']],
    'settings:ram': ['settings_ram', ['ram']],
    'game:resetVideo': ['game_reset_video', ['id']],
    'options:sources': ['options_sources', ['id']],
    'options:import': ['options_import', ['id', 'key']],
    'mods:view': ['mods_view_cmd', ['id']],
    'mods:optional': ['mods_optional', ['id', 'key', 'enabled']],
    'mods:add': ['mods_add', ['id', 'files']],
    'mods:toggle': ['mods_toggle', ['id', 'file', 'enabled']],
    'mods:remove': ['mods_remove', ['id', 'file']],
    'mods:folder': ['mods_folder', ['id']],
    'mods:updates': ['mods_updates', ['id']],
    'mods:update': ['mods_update', ['id', 'file']],
    'packs:view': ['packs_view_cmd', ['id', 'kind']],
    'packs:add': ['packs_add', ['id', 'kind', 'files']],
    'packs:remove': ['packs_remove', ['id', 'kind', 'file']],
    'packs:folder': ['packs_folder', ['id', 'kind']],
    'packs:sources': ['packs_sources', ['id', 'kind']],
    'packs:sourceList': ['packs_source_list', ['id', 'kind', 'key']],
    'packs:import': ['packs_import', ['id', 'kind', 'key', 'files']],
    'open:gameDir': ['open_game_dir', ['id', 'sub']],
    'open:dataDir': ['open_data_dir', []],
    'open:external': ['open_external', ['url']],
    'auth:hub': ['auth_hub', ['options']],
    'auth:cancelPairing': ['auth_cancel_pairing', []],
    'auth:microsoft': ['auth_microsoft', []],
    'auth:cancelMicrosoft': ['auth_cancel_microsoft', []],
    'accounts:select': ['accounts_select', ['uuid']],
    'accounts:remove': ['accounts_remove', ['uuid']],
    'auth:logout': ['auth_logout', []],
    'auth:login': ['auth_login', ['creds']],
    'auth:register': ['auth_register', ['form']],
    'game:stop': ['game_stop', []],
    'settings:discord': ['settings_discord', ['enabled']],
    'open:logs': ['open_logs', []],
    'logs:list': ['logs_list', ['id']],
    'logs:read': ['logs_read', ['id', 'key']],
    'logs:share': ['logs_share', ['id', 'key']],
    'logs:unshare': ['logs_unshare', ['lien']],
    'logs:reveal': ['logs_reveal', ['id', 'key']],
    'diagnostic:run': ['diagnostic_run', []],
    'diagnostic:copy': ['diagnostic_copy', ['text']],
    'friends:snapshot': ['friends_snapshot', []],
    'friends:search': ['friends_search', ['q']],
    'friends:suggestions': ['friends_suggestions', []],
    'friends:request': ['friends_request', ['userId']],
    'friends:respond': ['friends_respond', ['id', 'action']],
    'friends:cancel': ['friends_cancel', ['id']],
    'friends:remove': ['friends_remove', ['userId']],
    'friends:presence': ['friends_presence', ['change']],
    'friends:chatPoll': ['friends_chat_poll', ['opts']],
    'friends:chatOpen': ['friends_chat_open', ['friendId']],
    'friends:chatHistory': ['friends_chat_history', ['id', 'before']],
    'friends:chatSend': ['friends_chat_send', ['id', 'text']],
    'friends:groupCreate': ['friends_group_create', ['name', 'members']],
    'friends:groupRename': ['friends_group_rename', ['id', 'name']],
    'friends:groupInvite': ['friends_group_invite', ['id', 'userId']],
    'friends:groupLeave': ['friends_group_leave', ['id']],
    'chat:poll': ['chat_poll', ['opts']],
    'chat:history': ['chat_history', ['id', 'before']],
    'chat:post': ['chat_post', ['id', 'payload']],
    'chat:images': ['chat_images', ['id', 'items', 'payload']],
    'chat:edit': ['chat_edit', ['id', 'messageId', 'text']],
    'chat:delete': ['chat_delete', ['id', 'messageId']],
    'chat:react': ['chat_react', ['id', 'messageId', 'emoji', 'on']],
    'chat:typing': ['chat_typing', ['id']],
    'chat:forward': ['chat_forward', ['toId', 'fromId', 'messageId', 'text']],
    'chat:player': ['chat_player', ['userId']],
    'chat:link': ['chat_link', ['url']],
    'chat:myGame': ['chat_my_game', []],
    'chat:screenshots': ['chat_screenshots', ['wanted', 'limit']],
    'chat:groupRespond': ['chat_group_respond', ['id', 'action']],
    'chat:groupLook': ['chat_group_look', ['id', 'look']],
    'chat:groupLogo': ['chat_group_logo', ['id', 'data']],
    'chat:profileImage': ['chat_profile_image', ['kind', 'dataUrl']],
    'chat:chooseProfileImage': ['chat_choose_profile_image', ['kind']],
    'window:minimize': ['window_minimize', []],
    'window:toggleMaximize': ['window_toggle_maximize', []],
    'window:toggleFullScreen': ['window_toggle_full_screen', []],
    'window:close': ['window_close', []],
    'window:show': ['window_show', ['vue']],
  };

  /** Octets (Uint8Array) vers base64 : un tableau d'octets imbrique ne passe pas tel quel dans le JSON de l'IPC. */
  function enBase64(octets) {
    const u = octets instanceof Uint8Array ? octets : new Uint8Array(octets);
    let s = '';
    for (let k = 0; k < u.length; k += 0x8000) s += String.fromCharCode.apply(null, u.subarray(k, k + 0x8000));
    return btoa(s);
  }

  function appeler(canal, ...valeurs) {
    const porte = PORTES[canal];
    if (!porte) return Promise.reject(new Error(`Pas encore porté : ${canal}`));
    const [commande, noms] = porte;
    const args = {};
    noms.forEach((n, k) => { if (valeurs[k] !== undefined && valeurs[k] !== null) args[n] = valeurs[k]; });
    // Rust rejette une chaine nue, ipcRenderer une Error : l'interface lit `ex.message`.
    return T.invoke(commande, args).catch((e) => { throw e instanceof Error ? e : new Error(typeof e === 'string' ? e : (e?.message || String(e))); });
  }

  // `ipcRenderer.send` : sans reponse attendue, une erreur ne doit pas remonter en rejet non traite.
  const envoyer = (canal, ...v) => { appeler(canal, ...v).catch((e) => console.warn(String(e?.message || e))); };

  /** Abonnement a un evenement emis par Rust ; rend de quoi se desabonner, comme `sub()`. */
  function ecouter(evenement, cb) {
    const handler = T.transformCallback((e) => cb(e.payload));
    const id = T.invoke('plugin:event|listen', { event: evenement, target: { kind: 'Any' }, handler });
    return () => { id.then((eventId) => T.invoke('plugin:event|unlisten', { event: evenement, eventId })).catch(() => {}); };
  }

  // Alertes decidees cote Rust (installation finie, preparation interrompue) :
  // la page les dessine, comme sous Electron, et un clic ramene le launcher devant.
  ecouter('notif:native', ({ title, body, vue }) => {
    try {
      const n = new Notification(title, { body, silent: false });
      n.onclick = () => { envoyer('window:show', vue || null); };
    } catch { /* notifications refusees par le systeme */ }
  });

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
    // Chemin d'un fichier depose : seuls les fichiers fabriques plus bas, a
    // partir de l'evenement natif de Tauri, en ont un. Le processus natif
    // n'acceptera de toute facon que les chemins qu'il a lui-meme vu deposer.
    pathOf: (file) => chemins.get(file) || '',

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
    chatImages: (id, items, payload) => appeler('chat:images', id, (items || []).map((it) => (it && it.data ? { ...it, data: enBase64(it.data) } : it)), payload || {}),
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
    groupLogo: (id, data) => appeler('chat:groupLogo', id, data ? enBase64(data) : null),
    profileImage: (kind, dataUrl) => appeler('chat:profileImage', kind, dataUrl ?? null),
    chooseProfileImage: i('chat:chooseProfileImage'),
    close: () => envoyer('window:close'),
  };

  /*
   * Glisser-deposer : WebView2 ne donne pas les chemins des fichiers deposes,
   * et le gestionnaire natif de Tauri les intercepte. On rejoue donc
   * dragenter, dragover, dragleave et drop sur l'element vise, avec des
   * fichiers dont pathOf connait le chemin : la page ne change pas.
   */
  const chemins = new WeakMap();
  let transfert = null;
  let survole = null;
  const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
  const typeDe = (c) => TYPES[String(c.split('.').pop()).toLowerCase()] || '';
  /** Une image deposee est lue par le processus natif : une conversation en a besoin, pas seulement du chemin. */
  const remplir = async (liste) => {
    const t = new DataTransfer();
    for (const c of liste || []) {
      const type = typeDe(c);
      const octets = type ? await T.invoke('depot_image', { chemin: c }).catch(() => null) : null;
      const f = new File(octets ? [octets] : [], c.split(/[\\/]/).pop(), { type });
      chemins.set(f, c);
      t.items.add(f);
    }
    return t;
  };
  const elementEn = (x, y) => document.elementFromPoint(x / devicePixelRatio, y / devicePixelRatio) || document.body;
  const rejouer = (type, cible, x, y) => {
    cible.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfert, clientX: x / devicePixelRatio, clientY: y / devicePixelRatio }));
  };
  ecouter('fichiers:glisses', ({ etat, chemins: liste, x, y }) => {
    if (etat === 'enter') {
      transfert = new DataTransfer();
      for (const c of liste || []) {
        const f = new File([], c.split(/[\\/]/).pop(), { type: typeDe(c) });
        chemins.set(f, c);
        transfert.items.add(f);
      }
      survole = elementEn(x, y);
      rejouer('dragenter', survole, x, y);
      return;
    }
    if (!transfert) return;
    if (etat === 'over') {
      const el = elementEn(x, y);
      if (el !== survole) { if (survole) rejouer('dragleave', survole, x, y); survole = el; rejouer('dragenter', el, x, y); }
      rejouer('dragover', el, x, y);
      return;
    }
    if (etat === 'leave') { if (survole) rejouer('dragleave', survole, 0, 0); transfert = null; survole = null; return; }
    if (etat === 'drop') {
      remplir(liste).then((t) => { transfert = t; rejouer('drop', elementEn(x, y), x, y); transfert = null; survole = null; });
    }
  });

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
  // Electron n'avait pas de menu du clic droit ; celui d'Edge ne garde de sens que sur un texte.
  addEventListener('contextmenu', (e) => {
    if (!e.target?.closest?.('input, textarea, [contenteditable]') && !String(getSelection() || '')) e.preventDefault();
  });
  // Permission accordee d'office par le processus natif ; sans cette demande, WebView2 la laisse en attente.
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !region(e.target)) return;
    if (e.detail === 2) envoyer('window:toggleMaximize');
    else T.invoke('window_drag').catch(() => {});
  });
})();
