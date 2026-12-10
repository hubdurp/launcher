'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * Seule surface exposee au renderer. Pas de nodeIntegration, pas de require :
 * une faille dans une page distante (news, iframe) ne donne aucun acces disque.
 */
contextBridge.exposeInMainWorld('launcher', {
  getState: (options) => ipcRenderer.invoke('app:state', options || {}),

  selectInstance: (id) => ipcRenderer.invoke('instance:select', id),
  instanceStatus: (id) => ipcRenderer.invoke('instance:status', id),
  listNews: () => ipcRenderer.invoke('news:list'),
  instancesPlaying: () => ipcRenderer.invoke('instances:playing'),
  instanceSize: (id) => ipcRenderer.invoke('instance:size', id),
  optionSources: (id) => ipcRenderer.invoke('options:sources', id),
  importOptions: (id, key) => ipcRenderer.invoke('options:import', id, key),
  modsView: (id) => ipcRenderer.invoke('mods:view', id),
  setOptionalMod: (id, key, enabled) => ipcRenderer.invoke('mods:optional', id, key, enabled),
  addMods: (id, files) => ipcRenderer.invoke('mods:add', id, files),
  toggleMod: (id, file, enabled) => ipcRenderer.invoke('mods:toggle', id, file, enabled),
  removeMod: (id, file) => ipcRenderer.invoke('mods:remove', id, file),
  openModsFolder: (id) => ipcRenderer.invoke('mods:folder', id),
  modUpdates: (id) => ipcRenderer.invoke('mods:updates', id),
  updateMod: (id, file) => ipcRenderer.invoke('mods:update', id, file || null),
  packsView: (id, kind) => ipcRenderer.invoke('packs:view', id, kind),
  addPacks: (id, kind, files) => ipcRenderer.invoke('packs:add', id, kind, files),
  removePack: (id, kind, file) => ipcRenderer.invoke('packs:remove', id, kind, file),
  openPacksFolder: (id, kind) => ipcRenderer.invoke('packs:folder', id, kind),
  packSources: (id, kind) => ipcRenderer.invoke('packs:sources', id, kind),
  packSourceList: (id, kind, key) => ipcRenderer.invoke('packs:sourceList', id, kind, key),
  importPacks: (id, kind, key, files) => ipcRenderer.invoke('packs:import', id, kind, key, files),
  setDiscordPresence: (enabled) => ipcRenderer.invoke('settings:discord', enabled),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  gameSettings: () => ipcRenderer.invoke('game:settings'),
  instanceDisk: (id) => ipcRenderer.invoke('instance:disk', id),
  uninstall: (id, opts) => ipcRenderer.invoke('instance:uninstall', id, opts),
  resetVideo: (id) => ipcRenderer.invoke('game:resetVideo', id),
  chooseDataDir: () => ipcRenderer.invoke('data:choose'),
  moveDataDir: (cible) => ipcRenderer.invoke('data:move', cible),
  onDataMove: (cb) => ipcRenderer.on('data:move', (_e, v) => cb(v)),
  onNotifOpen: (cb) => ipcRenderer.on('notif:open', (_e, v) => cb(v)),
  showWindow: (vue) => ipcRenderer.send('window:show', vue),
  hubStatus: () => ipcRenderer.invoke('hub:status'),
  onHubStatus: (cb) => ipcRenderer.on('hub:status', (_e, v) => cb(v)),
  pauseInstall: (v) => ipcRenderer.invoke('install:pause', v),
  cancelInstall: () => ipcRenderer.invoke('install:cancel'),
  setGameSettings: (patch) => ipcRenderer.invoke('game:settings:set', patch),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  hardware: () => ipcRenderer.invoke('system:hardware'),
  whatsNewSeen: () => ipcRenderer.invoke('whatsnew:seen'),
  // Chemin d'un fichier depose sur la page : File.path n'existe plus depuis Electron 32.
  // Le chemin est signale au processus principal : c'est la preuve qu'il vient
  // d'un vrai fichier depose, que la page ne peut pas forger (voir mods:add).
  pathOf: (file) => {
    const chemin = webUtils.getPathForFile(file);
    if (chemin) ipcRenderer.sendSync('files:dropped', chemin);
    return chemin;
  },

  login: (credentials) => ipcRenderer.invoke('auth:login', credentials),
  register: (form) => ipcRenderer.invoke('auth:register', form),
  loginHub: (options) => ipcRenderer.invoke('auth:hub', options || {}),
  cancelPairing: () => ipcRenderer.invoke('auth:cancelPairing'),
  loginMicrosoft: () => ipcRenderer.invoke('auth:microsoft'),
  cancelMicrosoft: () => ipcRenderer.invoke('auth:cancelMicrosoft'),
  selectAccount: (uuid) => ipcRenderer.invoke('accounts:select', uuid),
  removeAccount: (uuid) => ipcRenderer.invoke('accounts:remove', uuid),
  logout: () => ipcRenderer.invoke('auth:logout'),

  play: (options) => ipcRenderer.invoke('game:play', options),
  stopGame: () => ipcRenderer.invoke('game:stop'),
  gameActivity: () => ipcRenderer.invoke('game:activity'),
  setRam: (ram) => ipcRenderer.invoke('settings:ram', ram),
  openExternal: (url) => ipcRenderer.invoke('open:external', url),

  onProgress: (cb) => sub('game:progress', cb),
  onGameEvent: (cb) => sub('game:event', cb),
  onAuthCode: (cb) => sub('auth:code', cb),
  onPairing: (cb) => sub('auth:pairing', cb),

  minimize: () => ipcRenderer.send('window:minimize'),
  toggleMaximize: () => ipcRenderer.send('window:toggleMaximize'),
  toggleFullScreen: () => ipcRenderer.send('window:toggleFullScreen'),
  onWindowState: (cb) => sub('window:state', cb),

  getUpdate: () => ipcRenderer.invoke('update:get'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  openGameDir: (id, sub) => ipcRenderer.invoke('open:gameDir', id, sub),
  openDataDir: () => ipcRenderer.invoke('open:dataDir'),
  openLogs: () => ipcRenderer.invoke('open:logs'),
  listLogs: (id) => ipcRenderer.invoke('logs:list', id),
  readLog: (id, key) => ipcRenderer.invoke('logs:read', id, key),
  shareLog: (id, key) => ipcRenderer.invoke('logs:share', id, key),
  unshareLog: (lien) => ipcRenderer.invoke('logs:unshare', lien),
  revealLog: (id, key) => ipcRenderer.invoke('logs:reveal', id, key),
  runDiagnostic: () => ipcRenderer.invoke('diagnostic:run'),
  copyReport: (text) => ipcRenderer.invoke('diagnostic:copy', text),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdate: (cb) => sub('update:state', cb),
  // Amis du HUB (voir src/renderer/amis.js).
  friendsSnapshot: () => ipcRenderer.invoke('friends:snapshot'),
  friendsSearch: (q) => ipcRenderer.invoke('friends:search', q),
  friendsSuggestions: () => ipcRenderer.invoke('friends:suggestions'),
  friendsRequest: (userId) => ipcRenderer.invoke('friends:request', userId),
  friendsRespond: (requestId, action) => ipcRenderer.invoke('friends:respond', requestId, action),
  friendsCancel: (requestId) => ipcRenderer.invoke('friends:cancel', requestId),
  friendsRemove: (userId) => ipcRenderer.invoke('friends:remove', userId),
  friendsPresence: (change) => ipcRenderer.invoke('friends:presence', change || {}),
  chatPoll: (opts) => ipcRenderer.invoke('friends:chatPoll', opts || {}),
  chatOpen: (friendId) => ipcRenderer.invoke('friends:chatOpen', friendId),
  chatHistory: (id, before) => ipcRenderer.invoke('friends:chatHistory', id, before),
  chatSend: (id, text) => ipcRenderer.invoke('friends:chatSend', id, text),
  groupCreate: (name, members) => ipcRenderer.invoke('friends:groupCreate', name, members),
  groupRename: (id, name) => ipcRenderer.invoke('friends:groupRename', id, name),
  groupInvite: (id, userId) => ipcRenderer.invoke('friends:groupInvite', id, userId),
  groupLeave: (id) => ipcRenderer.invoke('friends:groupLeave', id),
  // Messagerie enrichie (voir src/main/chat.js).
  chatSync: (opts) => ipcRenderer.invoke('chat:poll', opts || {}),
  chatOlder: (id, before) => ipcRenderer.invoke('chat:history', id, before),
  chatPost: (id, payload) => ipcRenderer.invoke('chat:post', id, payload || {}),
  chatImages: (id, items, payload) => ipcRenderer.invoke('chat:images', id, items, payload || {}),
  chatEdit: (id, messageId, text) => ipcRenderer.invoke('chat:edit', id, messageId, text),
  chatDelete: (id, messageId) => ipcRenderer.invoke('chat:delete', id, messageId),
  chatReact: (id, messageId, emoji, on) => ipcRenderer.invoke('chat:react', id, messageId, emoji, on),
  chatTyping: (id) => ipcRenderer.invoke('chat:typing', id),
  chatForward: (toId, fromId, messageId, text) => ipcRenderer.invoke('chat:forward', toId, fromId, messageId, text ?? ''),
  playerCard: (userId) => ipcRenderer.invoke('chat:player', userId),
  chatLink: (url) => ipcRenderer.invoke('chat:link', url),
  chatMyGame: () => ipcRenderer.invoke('chat:myGame'),
  chatScreenshots: (instance, limit) => ipcRenderer.invoke('chat:screenshots', instance || null, limit || null),
  groupRespond: (id, action) => ipcRenderer.invoke('chat:groupRespond', id, action),
  groupLook: (id, look) => ipcRenderer.invoke('chat:groupLook', id, look || {}),
  groupLogo: (id, data) => ipcRenderer.invoke('chat:groupLogo', id, data),
  profileImage: (kind, dataUrl) => ipcRenderer.invoke('chat:profileImage', kind, dataUrl ?? null),
  chooseProfileImage: (kind) => ipcRenderer.invoke('chat:chooseProfileImage', kind),
  close: () => ipcRenderer.send('window:close'),
});

function sub(channel, cb) {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}
