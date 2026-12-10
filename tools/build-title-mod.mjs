#!/usr/bin/env node
// Compile le mod « titre de fenetre » (mods/hub-title) et le range dans
// src/mods/hub-title.jar, embarque ensuite dans le launcher.
//
//   node tools/build-title-mod.mjs
//
// Pas de Gradle ni de Loom pour une seule classe : depuis 26.1, Minecraft n'est
// plus obfusque, les noms du jar sont ceux de l'execution. Il suffit de
// compiler contre le client, Mixin et Fabric Loader deja telecharges par le
// launcher, sans table de correspondance (refmap).
//
// Demande un JDK 25 (les classes de Minecraft 26.x sont en Java 25) : JDK25_HOME,
// ~/.jdks/openjdk-25*, ou a defaut JAVA_HOME.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = path.join(root, 'mods', 'hub-title');
const out = path.join(root, 'src', 'mods', 'hub-title.jar');
const data = process.env.LAUNCHER_DATA_DIR || path.join(os.homedir(), 'launcher-dev-data');
const MC = process.env.MC_VERSION || '26.3';

function jdkBin() {
  // Un JDK 25 explicite d'abord : JAVA_HOME pointe souvent sur un JDK plus
  // ancien, qui ne sait pas compiler pour Java 25.
  const candidates = [];
  if (process.env.JDK25_HOME) candidates.push(path.join(process.env.JDK25_HOME, 'bin'));
  const jdks = path.join(os.homedir(), '.jdks');
  if (fs.existsSync(jdks)) {
    for (const d of fs.readdirSync(jdks).filter((d) => /25/.test(d)).sort().reverse()) candidates.push(path.join(jdks, d, 'bin'));
  }
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin'));
  const exe = process.platform === 'win32' ? 'javac.exe' : 'javac';
  const bin = candidates.find((b) => fs.existsSync(path.join(b, exe)));
  if (!bin) throw new Error('JDK 25 introuvable : definir JDK25_HOME');
  return bin;
}

/** Le jar le plus recent d'une bibliotheque deja telechargee par le launcher. */
function library(group, name) {
  const dir = path.join(data, 'libraries', ...group.split('.'), name);
  const versions = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  const jar = versions.length && path.join(dir, versions.at(-1), `${name}-${versions.at(-1)}.jar`);
  if (!jar || !fs.existsSync(jar)) throw new Error(`${name} introuvable dans ${dir} : lancer une fois le jeu depuis le launcher`);
  return jar;
}

const client = path.join(data, 'versions', MC, `${MC}.jar`);
if (!fs.existsSync(client)) throw new Error(`Client ${MC} introuvable : ${client}`);
const classpath = [client, library('net.fabricmc', 'sponge-mixin'), library('net.fabricmc', 'fabric-loader')];

const bin = jdkBin();
const build = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-title-'));
const sources = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith('.java')) sources.push(p);
  }
})(path.join(mod, 'src'));

const run = (tool, args) => {
  const r = spawnSync(path.join(bin, tool), args, { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`${tool} a echoue`);
};

// Java 25 comme le jeu : javac refuse de lire des classes plus recentes que sa
// cible, et Minecraft 26.x l'exige de toute facon.
run('javac', ['--release', '25', '-nowarn', '-cp', classpath.join(path.delimiter), '-d', build, ...sources]);
for (const f of fs.readdirSync(path.join(mod, 'resources'))) {
  fs.copyFileSync(path.join(mod, 'resources', f), path.join(build, f));
}
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(out, { force: true });
run('jar', ['--create', '--file', out, '-C', build, '.']);
fs.rmSync(build, { recursive: true, force: true });
console.log(`${path.relative(root, out)} : ${fs.statSync(out).size} octets`);
