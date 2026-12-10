#!/usr/bin/env node
// Fabrique et signe un bundle d'interface.
//
//   node tools/sign-ui.mjs                 # incremente le build et signe src/renderer
//   node tools/sign-ui.mjs --init          # genere la paire de cles (une seule fois)
//
// Produit dans dist-ui/ :
//   ui-<build>.zip     le bundle
//   ui-latest.json     build, nom de fichier, sha256 et signature
//
// A publier derriere `ui.baseUrl`. `ui-latest.json` doit etre servi sans cache.
//
// La cle privee vit dans keys/ui-signing.key, hors du depot et hors du binaire.
// La perdre oblige a republier le launcher avec une nouvelle cle publique :
// la sauvegarder ailleurs qu'ici n'est pas une precaution superflue.

import { createHash, generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = path.join(root, 'keys', 'ui-signing.key');
const PUB = path.join(root, 'keys', 'ui-signing.pub');
const SRC = path.join(root, 'src', 'renderer');
const OUT = path.join(root, 'dist-ui');

if (process.argv.includes('--init')) {
  if (fssync.existsSync(KEY)) {
    console.error(`Une cle existe deja : ${KEY}`);
    console.error('La remplacer invaliderait tous les bundles publies. Supprimer le fichier a la main si vous y tenez.');
    process.exit(1);
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  await fs.mkdir(path.dirname(KEY), { recursive: true });
  await fs.writeFile(KEY, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  await fs.writeFile(PUB, pub);
  console.log(`Cle privee : ${KEY} (ne jamais commiter)`);
  console.log(`\nA coller dans config/pack.json sous ui.publicKey :\n`);
  console.log(JSON.stringify(pub));
  process.exit(0);
}

if (!fssync.existsSync(KEY)) {
  console.error(`Aucune cle de signature. Lancer d'abord : node tools/sign-ui.mjs --init`);
  process.exit(1);
}

// Le build est monotone : le launcher refuse tout bundle dont le numero
// n'est pas superieur a celui installe.
const previous = await fs.readFile(path.join(OUT, 'ui-latest.json'), 'utf8').then(JSON.parse).catch(() => null);
const build = (previous?.build ?? 0) + 1;

const zip = new AdmZip();
for (const rel of await walk(SRC)) {
  zip.addLocalFile(path.join(SRC, rel), path.dirname(rel) === '.' ? '' : path.dirname(rel));
}

await fs.mkdir(OUT, { recursive: true });
const file = `ui-${build}.zip`;
zip.writeZip(path.join(OUT, file));

const sha256 = await hashFile(path.join(OUT, file));
const signature = sign(null, Buffer.from(`${build}:${sha256}`, 'utf8'), createPrivateKey(await fs.readFile(KEY)))
  .toString('base64');

await fs.writeFile(path.join(OUT, 'ui-latest.json'), JSON.stringify({ build, file, sha256, signature }, null, 2));

console.log(`build ${build} | ${file} | ${(fssync.statSync(path.join(OUT, file)).size / 1024).toFixed(0)} Ko`);
console.log(`-> ${path.join(OUT, 'ui-latest.json')}`);

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

async function hashFile(f) {
  const h = createHash('sha256');
  h.update(await fs.readFile(f));
  return h.digest('hex');
}
