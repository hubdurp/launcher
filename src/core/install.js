'use strict';
const path = require('node:path');
const fsp = require('node:fs/promises');
const mojang = require('./mojang');
const fabric = require('./fabric');
const pack = require('./pack');
const mods = require('./mods');
const { ensureAuthlibInjector, prefetchMetadata } = require('./authlib');
const { layout } = require('./paths');
const state = require('./state');

/**
 * Installe tout ce qu'il faut pour lancer, et rend de quoi construire la commande.
 * Deux couches distinctes, et c'est volontaire :
 *   - vanilla + loader, decrits par les metadonnees officielles (hash fournis) ;
 *   - le pack du serveur, decrit par notre manifeste a nous.
 * Melanger les deux obligerait a republier 500 Mo d'assets a chaque mod ajoute.
 */
/** Etapes montrees au joueur, dans l'ordre. Le lancement du jeu s'y ajoute cote interface. */
const STEPS = [
  { key: 'prepare', label: 'Préparation' },
  { key: 'java', label: 'Java' },
  { key: 'game', label: 'Minecraft' },
  { key: 'assets', label: 'Ressources' },
  { key: 'pack', label: 'Contenu du serveur' },
];

async function install(cfg, tracker, opts = {}) {
  const paths = layout(cfg.id, cfg.appId);
  const concurrency = opts.concurrency || cfg.concurrency || 10;
  // Troisieme argument : la part du segment que couvre l'operation, quand il en compte plusieurs.
  const step = (key, label, part) => tracker.step(key, label, part);
  // Meme signature pour toutes les couches : fichiers termines, et suivi octet par octet de ceux en cours.
  const onProgress = (p) => tracker.count(p.done, p.total);
  const file = () => tracker.file();

  for (const dir of [paths.instance, paths.libraries, paths.assets, paths.natives, paths.mods]) {
    await fsp.mkdir(dir, { recursive: true });
  }

  step('prepare', 'Lecture des versions');
  const loaderVersion = cfg.loader === 'latest' ? await fabric.latestLoader() : cfg.loader;
  const [vanilla, loaderProfile] = await Promise.all([
    mojang.versionJSON(cfg.minecraft),
    fabric.profile(cfg.minecraft, loaderVersion),
  ]);
  const version = fabric.merge(vanilla, loaderProfile);

  const full = opts.repair === true;
  step('java', full ? 'Vérification de Java' : 'Java');
  const javaBin = await mojang.ensureJava(
    version.javaVersion?.component || 'java-runtime-delta',
    paths.java,
    { concurrency, onProgress, file, full },
  );

  step('game', 'Minecraft', [0, 0.45]);
  const versionDir = path.join(paths.versions, version.inheritsFrom);
  tracker.single();
  const clientJar = await mojang.downloadClient(vanilla, versionDir, { file });
  step('game', 'Bibliothèques du jeu', [0.45, 0.9]);
  const vanillaLibs = await mojang.downloadLibraries(vanilla, paths.libraries, { concurrency, onProgress, file, full });
  step('game', 'Fabric', [0.9, 1]);
  const loaderLibs = await fabric.downloadLoaderLibraries(loaderProfile, paths.libraries, { concurrency, onProgress, file });

  step('assets', full ? 'Vérification des ressources' : 'Ressources du jeu');
  const assetIndexId = await mojang.downloadAssets(vanilla, paths, { concurrency, onProgress, file, full });

  // L'agent suit l'INSTANCE, parce que c'est son serveur qui decide qui il
  // accepte. Une instance du hub fait valider ses sessions par notre serveur
  // d'authentification ; une instance premium par Mojang, sans agent. Charger
  // l'agent sur une instance premium rendrait la session du joueur invalide.
  // Un compte fictif de developpement n'en charge jamais.
  const viaHub = opts.account?.type === 'mojang';
  if (viaHub) step('assets', 'Authentification', [1, 1]);
  const authlib = viaHub && cfg.auth?.baseUrl
    ? {
        jar: await ensureAuthlibInjector(paths.root),
        url: cfg.auth.baseUrl,
        prefetched: await prefetchMetadata(cfg.auth.baseUrl),
      }
    : null;

  if (!cfg.packBaseUrl) {
    // Aucun pack configure : on s'arrete a un Fabric nu, ce qui suffit pour
    // verifier toute la chaine jusqu'au lancement du jeu.
    return { paths, javaBin, version, assetIndexId, authlib, classpath: [...loaderLibs, ...vanillaLibs, clientJar] };
  }

  step('pack', 'Vérification du contenu du serveur', [0, 0.15]);
  // Le hub ne sert le pack qu'au joueur autorise : chaque requete porte son jeton.
  const headers = cfg.packHeaders || {};
  const remote = await pack.fetchManifest(cfg.packBaseUrl, paths.manifest, { headers });
  // Les mods optionnels que le joueur a decoches sortent du manifeste : ni
  // telecharges, ni gardes (le menage du dossier mods les retire).
  const manifest = mods.applyChoices(remote.files, remote.mods, await mods.loadChoices(paths.instance));
  const total = Object.keys(manifest).length;

  const previous = await state.load(paths.instance);
  const checked = await state.diff(manifest, paths.instance, {
    state: previous,
    concurrency,
    full: opts.repair === true,
    onProgress,
  });
  // Graines deja presentes : le joueur les a peut-etre retouchees, on n'y touche plus,
  // meme pendant une reparation. Absentes, elles sont posees comme le reste.
  const graines = remote.seed || [];
  const gardees = [];
  const stale = [];
  for (const rel of checked.stale) {
    if (graines.length && pack.estGraine(rel, graines) && await fsp.stat(path.join(paths.instance, rel)).then(() => true, () => false)) gardees.push(rel);
    else stale.push(rel);
  }
  if (gardees.length) opts.onNote?.(`${gardees.length} fichier(s) de reglages gardes tels quels`);

  // Fichiers recus en avance pendant une partie (prepareUpdate) : poses sans retelecharger.
  const staging = path.join(paths.root, 'staging', cfg.id);
  const prepares = await fsp.readdir(staging).then((l) => l.length, () => 0);
  if (!prepares && pack.shouldUseArchive(stale.length, total, cfg.archiveThreshold ?? 0.3)) {
    // Un seul gros fichier : la barre suit ses octets, puis l'extraction fichier par fichier.
    step('pack', 'Téléchargement du contenu du serveur', [0.15, 0.8]);
    tracker.single();
    // L'archive reecrit tout : les graines du joueur sont mises de cote puis remises.
    const deCote = [];
    for (const rel of gardees) {
      const data = await fsp.readFile(path.join(paths.instance, rel)).catch(() => null);
      if (data) deCote.push([rel, data]);
    }
    await pack.downloadArchive(cfg.packBaseUrl, paths.instance, paths.archive, {
      headers,
      file,
      only: new Set(Object.keys(manifest)),
      onExtract: (done, count) => {
        if (done === 1) step('pack', 'Installation du contenu du serveur', [0.8, 0.9]);
        tracker.count(done, count);
      },
    });
    for (const [rel, data] of deCote) await fsp.writeFile(path.join(paths.instance, rel), data);
    // Chaque fichier extrait est rehache contre le manifeste : l'archive seule ne
    // prouve rien. Ce qui ne colle pas est redemande un par un, par son empreinte.
    step('pack', 'Vérification du contenu du serveur', [0.9, 1]);
    const aVerifier = Object.keys(manifest).filter((r) => !gardees.includes(r));
    const { ok, bad } = await pack.verifyExtracted(paths.instance, aVerifier, manifest, { concurrency, onProgress });
    if (bad.length) {
      opts.onNote?.(`${bad.length} fichier(s) de l'archive non conformes, retelecharges`);
      await pack.downloadFiles(cfg.packBaseUrl, paths.instance, bad, manifest, { concurrency, onProgress, file, headers });
    }
    // L'etat ne retient que des empreintes mesurees ici, ou garanties par le
    // telechargement unitaire qui refuse tout fichier dont le hash differe.
    checked.state = { manifestHash: state.manifestHash(manifest), files: ok };
    await state.record(checked.state, paths.instance, bad, manifest);
  } else if (stale.length) {
    step('pack', stale.length > 1 ? `Mise à jour de ${stale.length} fichiers du serveur` : 'Mise à jour d’un fichier du serveur', [0.15, 1]);
    await pack.downloadFiles(cfg.packBaseUrl, paths.instance, stale, manifest, { concurrency, onProgress, file, headers, staging: prepares ? staging : null });
    await state.record(checked.state, paths.instance, stale, manifest);
    checked.state.manifestHash = state.manifestHash(manifest);
  }

  await state.save(paths.instance, checked.state);
  if (prepares) await fsp.rm(staging, { recursive: true, force: true });

  const removed = await pack.cleanup(manifest, paths.instance, {
    keepFolders: cfg.keepFolders || [],
    strictFolders: cfg.strictFolders || ['mods'],
    allowedHashes: cfg.allowedHashes || [],
  });
  if (removed.length) opts.onNote?.(`${removed.length} fichier(s) hors modpack retire(s) du dossier mods`);

  return {
    paths,
    javaBin,
    version,
    assetIndexId,
    authlib,
    // Les libs du loader passent avant celles du jeu, le client.jar ferme la marche.
    classpath: [...loaderLibs, ...vanillaLibs, clientJar],
    allowCustomMods: remote.mods.allowCustom === true,
    // Instance sous vigie (son serveur a une cle au HUB) : lancement durci et
    // detections remontees. Les autres instances se lancent comme avant.
    vigie: remote.vigie === true,
    // Liste blanche des mods personnels, appliquee au lancement (core/mods.js).
    customPolicy: mods.customPolicy(remote.mods),
    // Publication du modpack installee : sert au « Quoi de neuf ».
    build: remote.build,
    // Bilan de la verification, pour la reparation.
    bilan: { total, verifie: checked.verified === true, remplaces: stale.length, gardes: gardees.length },
  };
}

/**
 * Poids d'une premiere installation : ce qui manque du jeu (Java, Minecraft,
 * ressources, partages entre serveurs) plus le contenu du serveur. Une
 * estimation, pour l'afficher sur le bouton ; elle ne decide de rien.
 */
async function estimate(cfg) {
  const paths = layout(cfg.id, cfg.appId);
  const vanilla = await mojang.versionJSON(cfg.minecraft);
  const there = (p) => fsp.access(p).then(() => true, () => false);
  let bytes = 0;

  if (!(await there(path.join(paths.versions, vanilla.id, `${vanilla.id}.jar`)))) bytes += vanilla.downloads.client.size || 0;
  for (const l of mojang.usableLibraries(vanilla)) {
    const a = l.downloads.artifact;
    if (!(await there(path.join(paths.libraries, a.path)))) bytes += a.size || 0;
  }
  const stamp = await fsp.readFile(path.join(paths.assets, '.verified.json'), 'utf8').then(JSON.parse, () => null);
  if (!stamp?.[vanilla.assetIndex.id]) bytes += vanilla.assetIndex.totalSize || 0;
  bytes += await mojang.javaMissingBytes(vanilla.javaVersion?.component || 'java-runtime-delta', paths.java);
  if (cfg.packBaseUrl) bytes += await pack.archiveSize(cfg.packBaseUrl, { headers: cfg.packHeaders || {} });
  return bytes;
}

/**
 * Mise a jour preparee pendant la partie : si le serveur a publie une nouvelle
 * version du modpack, ses fichiers nouveaux ou changes sont telecharges dans
 * staging/<id>, sans toucher au dossier du jeu qui tourne. Le lancement suivant
 * les pose sans attendre. Debit volontairement modeste : le joueur est en jeu.
 */
async function prepareUpdate(cfg, { build = null, onNote } = {}) {
  if (!cfg.packBaseUrl) return null;
  const paths = layout(cfg.id, cfg.appId);
  const headers = cfg.packHeaders || {};
  const remote = await pack.fetchManifest(cfg.packBaseUrl, `${paths.manifest}.prochain`, { headers });
  if (!Number.isInteger(remote.build) || remote.build === build) return null;
  const manifest = mods.applyChoices(remote.files, remote.mods, await mods.loadChoices(paths.instance));
  const checked = await state.diff(manifest, paths.instance, { state: await state.load(paths.instance), concurrency: 4 });
  const graines = remote.seed || [];
  const aPreparer = [];
  for (const rel of checked.stale) {
    if (graines.length && pack.estGraine(rel, graines) && await fsp.stat(path.join(paths.instance, rel)).then(() => true, () => false)) continue;
    aPreparer.push(rel);
  }
  if (!aPreparer.length) return { build: remote.build, fichiers: 0 };
  const staging = path.join(paths.root, 'staging', cfg.id);
  // Un meme contenu sous plusieurs chemins ne se telecharge qu'une fois : rangement par empreinte.
  const parEmpreinte = {};
  for (const rel of aPreparer) parEmpreinte[manifest[rel]] = manifest[rel];
  await pack.downloadFiles(cfg.packBaseUrl, staging, Object.keys(parEmpreinte), parEmpreinte, { concurrency: 2, headers });
  onNote?.(`${aPreparer.length} fichier(s) de la version ${remote.build} prepares pendant la partie`);
  return { build: remote.build, fichiers: aPreparer.length };
}

module.exports = { prepareUpdate, install, estimate, STEPS };
