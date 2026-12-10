#!/usr/bin/env node
// Lance le launcher en developpement, avec les donnees de jeu hors de %APPDATA%.
//
// Pourquoi : lance depuis une application empaquetee (une application Windows en MSIX,
// un terminal Flatpak ou Snap sous Linux), le processus voit %APPDATA% redirige
// vers un conteneur. Le meme jar existe alors sous deux chemins, Fabric ne
// reconnait plus ses propres bibliotheques parmi celles du classpath, les
// classe comme appartenant au jeu et le lancement echoue sur
// "trying to load FabricLoaderImpl from target class loader".
//
// Hors d'AppData, aucune redirection : les deux processus voient le meme chemin.
// En production le launcher installe n'est pas empaquete ainsi, le probleme
// n'existe pas et rien de tout ceci ne s'applique.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.LAUNCHER_DATA_DIR
  || path.join(os.homedir(), 'launcher-dev-data');

console.log(`donnees de jeu : ${dataDir}`);

// Le module electron exporte le chemin de son binaire : pas de shell, donc
// pas de concatenation d'arguments et pas d'avertissement de Node.
const electron = createRequire(import.meta.url)('electron');

spawn(electron, ['.'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, LAUNCHER_DATA_DIR: dataDir },
}).on('exit', (code) => process.exit(code ?? 0));
