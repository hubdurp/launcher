'use strict';
const path = require('node:path');
const { getJSON, download, runAll } = require('./net');

const META = 'https://meta.fabricmc.net/v2';

/** Profil de lancement Fabric : main class KnotClient + libs du loader. */
function profile(mc, loader) {
  return getJSON(`${META}/versions/loader/${encodeURIComponent(mc)}/${encodeURIComponent(loader)}/profile/json`);
}

async function latestLoader() {
  const list = await getJSON(`${META}/versions/loader`);
  return (list.find((l) => l.stable) || list[0]).version;
}

/**
 * Depuis Minecraft 26.1 le jeu n'est plus obfusque : l'artefact intermediary
 * existe toujours mais ne contient plus aucune correspondance, et le profil de
 * lancement ne le liste plus. C'est le cas normal, pas un defaut de support.
 * Ne jamais en faire un critere de compatibilite.
 */

/** net.fabricmc:fabric-loader:0.19.5 -> net/fabricmc/fabric-loader/0.19.5/fabric-loader-0.19.5.jar */
function mavenPath(name) {
  const [group, artifact, version, classifier] = name.split(':');
  const file = classifier ? `${artifact}-${version}-${classifier}.jar` : `${artifact}-${version}.jar`;
  return path.posix.join(group.replace(/\./g, '/'), artifact, version, file);
}

/**
 * Les libs Fabric n'ont pas de bloc downloads : on derive l'URL du maven et on
 * recupere le .sha1 publie a cote, sinon un jar corrompu passerait inapercu.
 */
async function downloadLoaderLibraries(fabricProfile, libsDir, { concurrency, onProgress, file }) {
  const libs = fabricProfile.libraries || [];
  const out = [];
  const tasks = libs.map((l) => async () => {
    const rel = mavenPath(l.name);
    const url = (l.url || 'https://maven.fabricmc.net/').replace(/\/?$/, '/') + rel;
    const dest = path.join(libsDir, rel);
    const sha1 = l.sha1 || await fetchSha1(url);
    await download(url, dest, { sha1: sha1 || undefined, track: file?.() });
    out.push(dest);
  });
  await runAll(tasks, concurrency, (done, total) => onProgress?.({ phase: 'loader', done, total }));
  return out;
}

async function fetchSha1(url) {
  try {
    const res = await fetch(url + '.sha1');
    if (!res.ok) return null;
    return (await res.text()).trim().split(/\s+/)[0] || null;
  } catch { return null; }
}

/**
 * Fusion du profil loader et de la version vanilla dont il herite.
 * L'ordre du classpath compte : les libs du loader passent devant.
 */
function merge(vanilla, fabricProfile) {
  return {
    id: fabricProfile.id || `${vanilla.id}-fabric`,
    inheritsFrom: vanilla.id,
    mainClass: fabricProfile.mainClass || vanilla.mainClass,
    assetIndex: vanilla.assetIndex,
    javaVersion: vanilla.javaVersion,
    downloads: vanilla.downloads,
    logging: vanilla.logging,
    libraries: vanilla.libraries,
    loaderLibraries: fabricProfile.libraries || [],
    arguments: {
      game: [...(vanilla.arguments?.game || []), ...(fabricProfile.arguments?.game || [])],
      jvm: [...(vanilla.arguments?.jvm || []), ...(fabricProfile.arguments?.jvm || [])],
    },
  };
}

module.exports = { profile, latestLoader, mavenPath, downloadLoaderLibraries, merge };
