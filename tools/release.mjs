#!/usr/bin/env node
// Publie une nouvelle version du launcher : les launchers installes la
// proposent au joueur a leur prochaine ouverture.
//
//   npm version patch --no-git-tag-version   (ou minor, ou 0.2.0)
//   npm run release
//
// Construit l'installateur, puis l'envoie sur hubdurp.fr/dl/launcher. L'ordre
// compte : l'installateur d'abord, latest.yml en dernier. latest.yml est ce
// qui annonce la version ; publie avant l'installateur, il enverrait les
// launchers chercher un fichier qui n'existe pas encore.

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Serveur de distribution : hors du depot. Variables d'environnement, ou
// tools/release.local.json (ignore par git) : { "host": "...", "dir": "..." }.
const localConf = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./release.local.json', import.meta.url), 'utf8')); } catch { return {}; }
})();
const HOST = process.env.LAUNCHER_RELEASE_HOST || localConf.host;
const REMOTE = process.env.LAUNCHER_RELEASE_DIR || localConf.dir;
if (!HOST || !REMOTE) throw new Error('Serveur de publication inconnu : remplir tools/release.local.json ({ "host": "utilisateur@hote", "dir": "/dossier/distant" })');
const PUBLIC = 'https://hubdurp.fr/dl/launcher';
// Installateurs gardes sur le serveur : de quoi revenir en arriere, sans
// accumuler 80 Mo par version.
const KEEP = 3;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const exe = `Launcher-HUB-du-RP-${version}-setup.exe`;

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: opts.capture ? 'pipe' : 'inherit', encoding: 'utf8', shell: false });
  if (r.status !== 0) {
    if (opts.capture) process.stderr.write(r.stderr || '');
    throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} a echoue (code ${r.status})`);
  }
  return r.stdout;
}

// Republier une version deja en ligne ne ferait rien chez les joueurs : le
// launcher ne compare que les numeros.
const online = await fetch(`${PUBLIC}/latest.yml`, { cache: 'no-store' })
  .then((r) => (r.ok ? r.text() : ''))
  .catch(() => '');
const current = /^version:\s*(\S+)/m.exec(online)?.[1];
if (current === version) {
  console.error(`La version ${version} est deja en ligne. Montez le numero : npm version patch --no-git-tag-version`);
  process.exit(1);
}

// Les nouveautes de la version voyagent dans latest.yml (releaseNotes) : le
// launcher les montre avant meme d'installer. electron-builder lit
// build/release-notes.md ; on l'ecrit depuis src/nouveautes.json, la meme
// source que la fenetre « Nouveautes » apres installation.
const notes = JSON.parse(fs.readFileSync(path.join(root, 'src', 'nouveautes.json'), 'utf8'));
const entry = notes.find((n) => n.version === version);
if (!entry?.items?.length) {
  console.error(`Aucune nouveaute pour ${version} dans src/nouveautes.json : ajoutez-en avant de publier.`);
  process.exit(1);
}
fs.writeFileSync(path.join(root, 'build', 'release-notes.md'), `${entry.items.map((i) => `- ${i}`).join('\n')}\n`);

console.log(`Construction de la version ${version}${current ? ` (en ligne : ${current})` : ''}`);
const builder = path.join(root, 'node_modules', 'electron-builder', 'cli.js');
run(process.execPath, [builder, '--win', '--publish', 'never']);

const dist = path.join(root, 'dist');
for (const f of [exe, `${exe}.blockmap`, 'latest.yml']) {
  if (!fs.existsSync(path.join(dist, f))) throw new Error(`Fichier attendu absent : dist/${f}`);
}

// Signature hors serveur : sans la cle privee (keys/maj-signing.key, jamais
// envoyee), un serveur compromis ne peut pas faire accepter un autre installateur.
const cleMaj = path.join(root, 'keys', 'maj-signing.key');
if (!fs.existsSync(cleMaj)) throw new Error('Cle de signature des mises a jour absente : keys/maj-signing.key');
const empreinte = crypto.createHash('sha512').update(fs.readFileSync(path.join(dist, exe))).digest('base64');
const ymlLocal = fs.readFileSync(path.join(dist, 'latest.yml'), 'utf8');
if (!ymlLocal.includes(`sha512: ${empreinte}`)) throw new Error('latest.yml ne correspond pas a l\'installateur construit');
const signature = crypto.sign(null, Buffer.from(`hubrp-maj:${version}:${empreinte}`), crypto.createPrivateKey(fs.readFileSync(cleMaj)));
fs.writeFileSync(path.join(dist, `${exe}.sig`), signature.toString('base64'));

console.log('Envoi de l\'installateur');
run('scp', ['-q', path.join(dist, exe), path.join(dist, `${exe}.blockmap`), path.join(dist, `${exe}.sig`), `${HOST}:${REMOTE}/`]);

// Lien stable pour la page de telechargement du hub, toujours sur la derniere
// version ; puis menage des plus anciennes.
run('ssh', [HOST, [
  `cd ${REMOTE}`,
  `cp -f '${exe}' Launcher-HUB-du-RP-setup.exe`,
  `ls -t Launcher-HUB-du-RP-*-setup.exe | tail -n +${KEEP + 1} | while read f; do rm -f "$f" "$f.blockmap" "$f.sig"; done`,
].join(' && ')]);

console.log('Annonce de la version');
run('scp', ['-q', path.join(dist, 'latest.yml'), `${HOST}:${REMOTE}/latest.yml`]);

const check = await fetch(`${PUBLIC}/latest.yml`, { cache: 'no-store' }).then((r) => r.text());
if (!check.includes(`version: ${version}`)) throw new Error('latest.yml en ligne ne porte pas la nouvelle version');
if (!check.includes('releaseNotes')) console.warn('Attention : latest.yml ne porte pas les nouveautes (releaseNotes).');
console.log(`Version ${version} en ligne. Les launchers installes la proposeront a leur prochaine ouverture.`);
console.log(`Telechargement direct : ${PUBLIC}/Launcher-HUB-du-RP-setup.exe`);
