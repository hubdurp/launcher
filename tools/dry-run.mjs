#!/usr/bin/env node
// Resout les metadonnees et imprime la ligne de commande qui serait executee,
// sans rien telecharger. Utile quand le jeu refuse de demarrer : on voit
// immediatement si le classpath, la main class ou un argument est en cause.
//
//   node tools/dry-run.mjs

import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const cfg = require('../config/pack.json');
const mojang = require('../src/core/mojang');
const fabric = require('../src/core/fabric');
const { buildArgs } = require('../src/core/launch');
const { layout } = require('../src/core/paths');

const loaderVersion = cfg.loader === 'latest' ? await fabric.latestLoader() : cfg.loader;
const [vanilla, loaderProfile] = await Promise.all([
  mojang.versionJSON(cfg.minecraft),
  fabric.profile(cfg.minecraft, loaderVersion),
]);

const version = fabric.merge(vanilla, loaderProfile);
const paths = layout(cfg.id, '.launcher');
const libs = mojang.usableLibraries(vanilla);

const classpath = [
  ...loaderProfile.libraries.map((l) => path.join(paths.libraries, fabric.mavenPath(l.name))),
  ...libs.map((l) => path.join(paths.libraries, l.downloads.artifact.path)),
  path.join(paths.versions, vanilla.id, `${vanilla.id}.jar`),
];

const args = buildArgs(
  { paths, version, assetIndexId: vanilla.assetIndex.id, classpath },
  { username: 'Joueur', uuid: '00000000-0000-0000-0000-000000000000', accessToken: 'token', type: 'msa' },
  { minRam: cfg.ram.min, maxRam: cfg.ram.max },
);

console.log(`Minecraft ${cfg.minecraft} + Fabric ${loaderVersion}`);
console.log(`Java requis  : ${version.javaVersion.component} (Java ${version.javaVersion.majorVersion})`);
console.log(`Main class   : ${version.mainClass}`);
console.log(`Classpath    : ${classpath.length} entrees`);
console.log(`Assets       : index ${vanilla.assetIndex.id}, ${(vanilla.assetIndex.totalSize / 1024 / 1024).toFixed(0)} Mo`);
console.log('\nCommande :\n');
console.log(args.map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' \\\n  ').slice(0, 4000));
