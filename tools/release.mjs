#!/usr/bin/env node
// Publie une nouvelle version du launcher : les launchers installes la
// proposent au joueur a leur prochaine ouverture.
//
//   npm run release                construit, signe et publie
//   npm run release -- --a-sec     construit et signe seulement (dossier dist/)
//   npm run release -- --linux     la meme chose pour l'AppImage de Linux
//   npm run release -- --mac       la meme chose pour macOS, construit par GitHub
//
// Chaque systeme a son annonce (latest.yml, latest-linux.yml, latest-mac.yml) :
// publier l'un ne propose rien aux joueurs des autres.
//
// Le numero se monte dans package.json ET src-tauri/Cargo.toml (build.rs refuse
// deux versions differentes), avec une entree dans src/nouveautes.json.
//
// L'ordre compte : l'installateur et sa signature d'abord, latest.yml en
// dernier. latest.yml est ce qui annonce la version ; publie avant
// l'installateur, il enverrait les launchers chercher un fichier absent.

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Serveurs et cles : hors du depot. tools/release.local.json (ignore par git) :
// { "host": "utilisateur@hote", "dir": "/dossier/distant", "cles": "chemin/keys",
//   "construction": { "host": "utilisateur@hote", "port": 22, "dir": "launcher-tauri" } }
// Sans « construction », le programme se compile sur ce poste.
const local = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./release.local.json', import.meta.url), 'utf8')); } catch { return {}; }
})();
const HOST = process.env.LAUNCHER_RELEASE_HOST || local.host;
const REMOTE = process.env.LAUNCHER_RELEASE_DIR || local.dir;
const PUBLIC = 'https://hubdurp.fr/dl/launcher';
// Installateurs gardes sur le serveur : de quoi revenir en arriere.
const KEEP = 3;
const aSec = process.argv.includes('--a-sec');
const linux = process.argv.includes('--linux');
const mac = process.argv.includes('--mac');
if (!aSec && (!HOST || !REMOTE)) throw new Error('Serveur de publication inconnu : remplir tools/release.local.json');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const FIN = mac ? '-mac.tar.gz' : linux ? '-x86_64.AppImage' : '-setup.exe';
const exe = `Launcher-HUB-du-RP-${version}${FIN}`;
const ANNONCE = mac ? 'latest-mac.yml' : linux ? 'latest-linux.yml' : 'latest.yml';
const STABLE = mac ? 'Launcher-HUB-du-RP.dmg' : linux ? 'Launcher-HUB-du-RP.AppImage' : 'Launcher-HUB-du-RP-setup.exe';
// macOS s'installe depuis une image disque ; l'archive ne sert qu'aux mises a jour.
const TELECHARGE = mac ? `Launcher-HUB-du-RP-${version}.dmg` : exe;
const CIBLE = 'x86_64-pc-windows-msvc';

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], shell: false, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} a echoue (code ${r.status})`);
  return r.stdout;
}

if (!aSec) {
  // Republier une version deja en ligne ne ferait rien : le launcher ne compare que les numeros.
  const online = await fetch(`${PUBLIC}/${ANNONCE}`, { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
  if (/^version:\s*(\S+)/m.exec(online)?.[1] === version) throw new Error(`La version ${version} est deja en ligne : montez le numero`);
}

const entry = JSON.parse(fs.readFileSync(path.join(root, 'src', 'nouveautes.json'), 'utf8')).find((n) => n.version === version);
if (!entry?.items?.length) throw new Error(`Aucune nouveaute pour ${version} dans src/nouveautes.json`);

// Signature hors serveur : sans la cle privee, jamais envoyee, un serveur
// compromis ne peut pas faire accepter un autre installateur.
const cles = path.resolve(root, local.cles || 'keys');
const prive = path.join(cles, 'maj-signing.key');
if (!fs.existsSync(prive)) throw new Error('Cle de signature des mises a jour absente : maj-signing.key');

console.log(`Construction de la version ${version}`);
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });
const produit = linux
  ? `src-tauri/target-linux/release/bundle/appimage/Launcher-HUB-du-RP_${version}_amd64.AppImage`
  : `src-tauri/target/${CIBLE}/release/bundle/nsis/Launcher - Hub du RP_${version}_x64-setup.exe`;
const c = !mac && local.construction && { ...local.construction };
if (linux && !c) throw new Error('Linux se construit sur une machine Linux avec Docker : remplir « construction »');
if (mac) {
  // Seul un resultat construit depuis le commit present ici est accepte.
  const lire = (cmd, args) => run(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] }).toString().trim();
  if (lire('git', ['status', '--porcelain'])) throw new Error('Des fichiers ne sont pas commites : GitHub a construit autre chose');
  const commit = lire('git', ['rev-parse', 'HEAD']);
  const [essai] = JSON.parse(lire('gh', ['run', 'list', '--repo', 'hubdurp/launcher', '--workflow', 'mac.yml', '--commit', commit, '--status', 'success', '--limit', '1', '--json', 'databaseId']));
  if (!essai) throw new Error(`Aucune construction macOS reussie sur GitHub pour ${commit.slice(0, 7)}`);
  for (const f of [exe, TELECHARGE]) fs.rmSync(path.join(dist, f), { force: true });
  run('gh', ['run', 'download', String(essai.databaseId), '--repo', 'hubdurp/launcher', '--name', 'mac', '--dir', dist]);
} else if (c) {
  if (linux) c.dir = c.dirLinux || `${c.dir}-linux`;
  const ssh = ['-p', String(c.port || 22), c.host];
  // Seuls les fichiers suivis partent : ni cles, ni reglages locaux, ni node_modules.
  // La copie distante est refaite a neuf, sauf les compilations deja faites.
  const listes = run('git', ['ls-files', '-z'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const archive = run('tar', ['--null', '-T', '-', '-cf', '-'], { stdio: ['pipe', 'pipe', 'inherit'], input: listes, maxBuffer: 1 << 30 });
  run('ssh', [...ssh, `mkdir -p '${c.dir}' && cd '${c.dir}' && find . -mindepth 1 -maxdepth 1 ! -name src-tauri -exec rm -rf {} + && { [ ! -d src-tauri ] || find src-tauri -mindepth 1 -maxdepth 1 ! -name 'target*' -exec rm -rf {} +; } && tar -xf -`], { stdio: ['pipe', 'inherit', 'inherit'], input: archive });
  if (linux) run('ssh', [...ssh, `cd '${c.dir}' && bash tools/linux/dans-image.sh 'cargo tauri build --bundles appimage'`]);
  else run('ssh', [...ssh, `export PATH="$HOME/.cargo/bin:$PATH" CARGO_INCREMENTAL=0; cd '${c.dir}/src-tauri' && cargo tauri build --runner cargo-xwin --target ${CIBLE} --bundles nsis`]);
  const octets = run('ssh', [...ssh, `cat '${c.dir}/${produit}'`], { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 30 });
  fs.writeFileSync(path.join(dist, exe), octets);
} else {
  run('cargo', ['tauri', 'build', '--target', CIBLE, '--bundles', 'nsis'], { cwd: path.join(root, 'src-tauri') });
  fs.copyFileSync(path.join(root, produit), path.join(dist, exe));
}

const buf = fs.readFileSync(path.join(dist, exe));
const empreinte = crypto.createHash('sha512').update(buf).digest('base64');
const message = Buffer.from(`hubrp-maj:${version}:${empreinte}`);
const signature = crypto.sign(null, message, crypto.createPrivateKey(fs.readFileSync(prive)));
// La cle publique est celle que porte le launcher : une autre cle publierait une version que personne n'accepterait.
const publique = /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/.exec(fs.readFileSync(path.join(root, 'src-tauri', 'src', 'maj.rs'), 'utf8'))[0].replaceAll('\\n', '\n');
if (!crypto.verify(null, message, crypto.createPublicKey(publique), signature)) throw new Error('La signature ne correspond pas a la cle du launcher');
fs.writeFileSync(path.join(dist, `${exe}.sig`), signature.toString('base64'));

// Format d'electron-updater, lu aussi par le launcher : les anciennes versions passent par la.
// Les nouveautes y voyagent (releaseNotes) : le launcher les montre avant d'installer.
fs.writeFileSync(path.join(dist, ANNONCE), [
  `version: ${version}`, 'files:', `  - url: ${exe}`, `    sha512: ${empreinte}`, `    size: ${buf.length}`,
  `path: ${exe}`, `sha512: ${empreinte}`, 'releaseNotes: |', ...entry.items.map((i) => `  - ${i}`), `releaseDate: '${new Date().toISOString()}'`, '',
].join('\n'));
console.log(`Construit et signe : dist/${exe} (${(buf.length / 1048576).toFixed(1)} Mio)`);
if (aSec) process.exit(0);

console.log(`Envoi de ${exe}`);
run('scp', ['-q', ...new Set([exe, TELECHARGE, `${exe}.sig`].map((f) => path.join(dist, f))), `${HOST}:${REMOTE}/`]);
// Lien stable pour la page de telechargement du HUB ; puis menage des plus anciennes versions.
run('ssh', [HOST, [
  `cd ${REMOTE}`,
  `cp -f '${TELECHARGE}' ${STABLE}`,
  `ls -t Launcher-HUB-du-RP-*${FIN} | tail -n +${KEEP + 1} | while read f; do rm -f "$f" "$f.blockmap" "$f.sig"; done`,
  ...(mac ? [`ls -t Launcher-HUB-du-RP-*.dmg | tail -n +${KEEP + 1} | while read f; do rm -f "$f"; done`] : []),
].join(' && ')]);
console.log('Annonce de la version');
run('scp', ['-q', path.join(dist, ANNONCE), `${HOST}:${REMOTE}/${ANNONCE}`]);
const check = await fetch(`${PUBLIC}/${ANNONCE}`, { cache: 'no-store' }).then((r) => r.text());
if (!check.includes(`version: ${version}`)) throw new Error(`${ANNONCE} en ligne ne porte pas la nouvelle version`);
console.log(`Version ${version} en ligne.\nTelechargement direct : ${PUBLIC}/${STABLE}`);
