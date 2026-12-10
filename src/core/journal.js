'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { redact } = require('./redact');

/**
 * Journal du launcher, sur disque : ce qu'on demande a un joueur de nous
 * envoyer quand quelque chose ne va pas.
 *
 * Tout y passe par redact() : aucun jeton ne peut s'y retrouver, meme par une
 * erreur qui en citerait un. Au-dela de 2 Mo, le journal courant devient
 * l'ancien : deux fichiers au plus, jamais de disque rempli par des logs.
 */
const MAX_BYTES = 2 * 1024 * 1024;
let file = null;

function open(dir) {
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'launcher.log');
  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, path.join(dir, 'launcher.old.log'));
  } catch { /* pas encore de journal */ }
  write('info', `--- demarrage ${new Date().toISOString()} ---`);
  return file;
}

function write(level, message) {
  const line = `[${new Date().toISOString().slice(11, 23)}] [${level}] ${redact(message)}\n`;
  if (!file) return;
  try { fs.appendFileSync(file, line); } catch { /* journal inaccessible : le launcher continue */ }
}

/**
 * Chronometre une etape : `const fin = temps('installation'); ...; fin();`
 * Les lignes [TEMPS] disent ou part le temps d'un lancement lent, sans avoir a
 * reproduire le probleme chez le joueur.
 */
function temps(label) {
  const start = process.hrtime.bigint();
  return (detail = '') => {
    const ms = Number((process.hrtime.bigint() - start) / 1_000_000n);
    write('temps', `${label} : ${ms} ms${detail ? ` (${detail})` : ''}`);
    return ms;
  };
}

/** Dernieres lignes, pour le rapport de diagnostic. */
function tail(lines = 60) {
  if (!file) return '';
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

const path_ = () => file;

module.exports = { open, write, temps, tail, path: path_ };
