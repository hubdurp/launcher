'use strict';
const os = require('node:os');
const path = require('node:path');

/** Racine des donnees de jeu, hors du dossier d'installation du launcher. */
function rootDir(appId = '.launcher') {
  // Sous une application empaquetee (MSIX, Flatpak, Snap), %APPDATA% peut etre
  // redirige vers un conteneur : le meme fichier existe alors sous deux chemins,
  // ce qui casse la resolution des code sources cote Java.
  if (process.env.LAUNCHER_DATA_DIR) return process.env.LAUNCHER_DATA_DIR;
  if (process.platform === 'win32') return path.join(process.env.APPDATA, appId);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', appId);
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), appId);
}

/**
 * Tout ce qui est partageable entre versions (libs, assets, java) vit a la racine.
 * Seul le game dir est cloisonne par pack : deux packs sur la meme version
 * de Minecraft ne retelechargent pas 500 Mo d'assets chacun.
 */
function layout(packId, appId) {
  const root = rootDir(appId);
  const instance = path.join(root, 'instances', packId);
  return {
    root,
    instance,                                        // game dir passe a Minecraft
    libraries: path.join(root, 'libraries'),
    assets: path.join(root, 'assets'),
    assetObjects: path.join(root, 'assets', 'objects'),
    assetIndexes: path.join(root, 'assets', 'indexes'),
    versions: path.join(root, 'versions'),
    java: path.join(root, 'java'),
    natives: path.join(instance, 'natives'),
    mods: path.join(instance, 'mods'),
    manifest: path.join(root, `manifest_${packId}.json`),
    archive: path.join(root, `latest_${packId}.zip`),
    logs: path.join(root, 'logs'),
  };
}

module.exports = { rootDir, layout };
