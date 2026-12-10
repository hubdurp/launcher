'use strict';
/*
 * Signature Authenticode des executables, appelee par electron-builder pour
 * chaque fichier (application, desinstalleur, installateur).
 *
 * Certificat Certum « Open Source Code Signing » dans le cloud : SimplySign
 * Desktop, une fois connecte (code de l'appli mobile), monte le certificat dans
 * le magasin Windows de l'utilisateur. signtool le designe par son empreinte.
 *
 * Empreinte : variable CERTUM_SHA1, ou « certSha1 » dans tools/release.local.json.
 * Sans empreinte, rien n'est signe : un build local reste possible sans certificat.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const HORODATAGE = 'http://time.certum.pl';

function empreinte() {
  if (process.env.CERTUM_SHA1) return process.env.CERTUM_SHA1;
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'release.local.json'), 'utf8')).certSha1 || null;
  } catch {
    return null;
  }
}

/** signtool du SDK Windows le plus recent, ou celui qu'electron-builder garde en cache. */
function signtool() {
  if (process.env.SIGNTOOL && fs.existsSync(process.env.SIGNTOOL)) return process.env.SIGNTOOL;
  const kits = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  const candidats = [];
  if (fs.existsSync(kits)) {
    for (const v of fs.readdirSync(kits).filter((d) => /^10\./.test(d)).sort().reverse()) {
      candidats.push(path.join(kits, v, 'x64', 'signtool.exe'));
    }
  }
  if (process.env.LOCALAPPDATA) {
    candidats.push(path.join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache', 'winCodeSign', 'winCodeSign-2.6.0', 'windows-10', 'x64', 'signtool.exe'));
  }
  const trouve = candidats.find((c) => fs.existsSync(c));
  if (!trouve) throw new Error('signtool.exe introuvable : installer le SDK Windows ou definir SIGNTOOL');
  return trouve;
}

exports.default = async function signer(configuration) {
  const sha1 = empreinte();
  if (!sha1) {
    console.log(`  • signature sautee (aucun certificat) : ${path.basename(configuration.path)}`);
    return;
  }
  if (!/^[0-9a-f]{40}$/i.test(sha1)) throw new Error('Empreinte du certificat invalide (40 caracteres hexadecimaux attendus)');
  execFileSync(signtool(), [
    'sign', '/sha1', sha1, '/fd', 'sha256', '/tr', HORODATAGE, '/td', 'sha256',
    ...(configuration.isNest ? ['/as'] : []),
    configuration.path,
  ], { stdio: 'inherit' });
};
