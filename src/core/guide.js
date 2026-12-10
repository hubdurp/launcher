'use strict';

/**
 * Erreurs traduites pour le joueur : un titre, une explication, et l'action qui
 * a le plus de chances de regler le probleme.
 *
 * Une erreur brute (« EPERM: operation not permitted, rename ... ») ne dit rien
 * a un joueur ; « Un fichier est bloque, souvent par l'antivirus » plus un
 * bouton vers le diagnostic, si. Actions possibles, interpretees par
 * l'interface : `memoire` (parametres de jeu), `plus_ram`, `video` (affichage reinitialise), `comptes`, `diagnostic`,
 * `reparer`, `reessayer`, `mods` (fenetre des mods du serveur).
 */

const G = (title, text, action = null) => ({ title, text, action });

/** Erreur survenue pendant l'installation ou le demarrage. */
function fromError(err) {
  const msg = String(err?.message || err || '');
  const code = err?.code || /\b(E[A-Z]{3,})\b/.exec(msg)?.[1];

  if (msg === 'BUSY') {
    return G('Une partie est déjà en cours', 'Ferme le jeu en cours ou attends la fin de l’installation, puis relance.');
  }
  if (/ne repond pas|sans reponse/i.test(msg)) {
    return G('Connexion interrompue', 'Vérifie ta connexion, puis relance.', 'reessayer');
  }
  if (msg === 'NEED_MICROSOFT') {
    return G('Compte Minecraft requis', 'Ajoute ton compte Microsoft qui possède Minecraft Java.', 'comptes');
  }
  if (msg === 'NEED_HUB') {
    return G('Compte Discord requis', 'Connecte ton compte Discord du HUB pour jouer sur ce serveur.', 'comptes');
  }
  if (/Session .*expir|reconnectez/i.test(msg)) {
    return G('Session expirée', 'Reconnecte ce compte dans les paramètres.', 'comptes');
  }
  if (/Instance inaccessible/i.test(msg)) {
    return G('Accès retiré', 'Contacte l’équipe du serveur si c’est une erreur.');
  }
  if (msg.startsWith('DISK_FULL:')) {
    return G('Disque presque plein', `Il reste ${msg.split(':')[1]}. Libère au moins 3 Go, puis relance.`, 'reessayer');
  }
  if (code === 'ENOSPC') {
    return G('Disque plein', 'Libère de l’espace, puis relance.', 'reessayer');
  }
  if (['EPERM', 'EACCES', 'EBUSY'].includes(code)) {
    return G(
      'Un fichier est bloqué',
      'Ferme le jeu s’il tourne et vérifie ton antivirus, puis relance.',
      'diagnostic',
    );
  }
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'].includes(code)
    || /fetch failed|network|socket|timeout|aborted|HTTP 5\d\d/i.test(msg)) {
    return G('Connexion interrompue', 'Vérifie ta connexion, puis lance le diagnostic.', 'diagnostic');
  }
  if (/hash .*invalide|Echec du telechargement/i.test(msg)) {
    return G('Fichier corrompu', 'Clique sur « Réparer » pour le retélécharger.', 'reparer');
  }
  if (/HTTP 40[13]/.test(msg)) {
    return G('Accès refusé par le HUB', 'Reconnecte ton compte Discord.', 'comptes');
  }
  return G('Le lancement a échoué', msg || 'Erreur inconnue.', 'diagnostic');
}

/**
 * Mod que le texte designe, par ordre de fiabilite : la ligne de Fabric qui
 * nomme le mod fautif, puis le mixin qui a echoue, puis les « mods suspects »
 * du rapport de plantage. Rend { id, name } ou null.
 */
function culprit(t) {
  const tries = [
    // Could not execute entrypoint stage 'main' due to errors, provided by 'monmod'
    [/provided by '([a-z0-9_.-]+)'/i, 1],
    // Mixin apply for mod monmod failed / Mixin [x.mixins.json:...] from mod monmod
    [/Mixin apply for mod ([a-z0-9_.-]+) failed/i, 1],
    [/\bfrom mod ([a-z0-9_.-]+)/i, 1],
    // Suspected Mods: Mon Mod (monmod), ...
    [/Suspected Mods?:\s*(?:\r?\n\s*)?[^\r\n(]*\(([a-z0-9_.-]+)\)/i, 1],
  ];
  for (const [re, group] of tries) {
    const m = re.exec(t);
    if (m && !/^(minecraft|java|fabricloader|fabric-api|mixinextras|none|unknown)$/i.test(m[group])) return { id: m[group].toLowerCase() };
  }
  return null;
}

/** Dependance manquante, telle que Fabric l'ecrit avant de refuser de demarrer. */
function missingDependency(t) {
  // - Mod 'Mon Mod' (monmod) 1.0 requires any version of mod 'Autre' (autre), which is missing!
  // - Mod 'Mon Mod' (monmod) 1.0 requires version 2.0 or later of 'autre', which is missing!
  const m = /Mod '([^']+)' \(([a-z0-9_.-]+)\)[^\n]*?requires[^\n]*?of (?:mod )?'([^']+)'(?: \(([a-z0-9_.-]+)\))?[^\n]*?(missing|but only the wrong version)/i.exec(t);
  if (!m) return null;
  return { mod: { name: m[1], id: m[2].toLowerCase() }, needs: m[3], wrong: /wrong/i.test(m[5]) };
}

/** Deux fois le meme mod. */
function duplicate(t) {
  const m = /(?:Duplicate|Found duplicate) mods?[^\n]*?(?:'([^']+)'|\b([a-z0-9_.-]+)\b) ?\(?([a-z0-9_.-]+)?/i.exec(t);
  if (!m) return null;
  return { name: m[1] || m[2] || m[3] || '' };
}

/**
 * Fin anormale du jeu : rapport de plantage, ou a defaut les dernieres lignes.
 * Le texte vient du jeu, on n'y cherche que des signatures connues.
 *
 * `ctx.custom` : mods personnels du joueur [{ id, name }]. Un mod en cause qui
 * en fait partie change tout : le joueur peut regler le probleme lui-meme en le
 * desactivant, sans attendre l'equipe du serveur.
 */
function fromCrash(text, ctx = {}) {
  const t = String(text || '');
  if (!t) return null;
  const custom = new Map((ctx.custom || []).filter((m) => m?.id).map((m) => [String(m.id).toLowerCase(), m.name || m.id]));
  const mine = (id) => (id && custom.has(id) ? custom.get(id) : null);

  if (/Could not reserve enough space|Error occurred during initialization of VM|Invalid maximum heap size/i.test(t)) {
    return G('Mémoire refusée par Java', 'Baisse la mémoire allouée dans les paramètres.', 'memoire');
  }
  if (/java\.lang\.OutOfMemoryError/.test(t)) {
    return G('Mémoire insuffisante', 'Augmente la mémoire allouée à 6 ou 8 Go.', 'plus_ram');
  }
  if (/trying to load net\.fabricmc\.loader\.impl\.FabricLoaderImpl from target class loader/.test(t)) {
    return G(
      'Dossier de données redirigé',
      'Lance le launcher depuis son raccourci.',
    );
  }
  const dep = missingDependency(t);
  if (dep) {
    const perso = mine(dep.mod.id);
    const what = dep.wrong ? `une autre version de « ${dep.needs} »` : `« ${dep.needs} », qui n’est pas installé`;
    if (perso) {
      return G(
        'Il manque un mod à l’un des tiens',
        `Ton mod « ${perso} » a besoin de ${what}. Ajoute-le, ou désactive « ${perso} » dans la fenêtre Mods.`,
        'mods',
      );
    }
    return G('Il manque un mod au modpack', `Le mod « ${dep.mod.name} » a besoin de ${what}. Envoie le rapport à l’équipe du serveur.`);
  }
  const dup = duplicate(t);
  if (dup) {
    return G(
      'Un mod est installé deux fois',
      `${dup.name ? `Retire « ${dup.name} »` : 'Retire-le'} de tes mods personnels. Sinon, clique sur « Réparer ».`,
      custom.size ? 'mods' : 'reparer',
    );
  }
  if (/UnsupportedClassVersionError|compiled by a more recent version of the Java Runtime/i.test(t)) {
    const who = culprit(t);
    const perso = mine(who?.id);
    if (perso) return G('Mod trop récent pour ce jeu', `Désactive ton mod « ${perso} » dans la fenêtre Mods, puis relance.`, 'mods');
    return G('Mod incompatible avec Java', 'Envoie le rapport à l’équipe du serveur.');
  }
  if (/ZipException|zip END header not found|invalid (CEN|LOC) header|Failed to read mod file|error in opening zip file/i.test(t)) {
    if (custom.size && [...custom.values()].some((n) => t.includes(n))) {
      return G('Un de tes mods est abîmé', 'Retire-le puis ajoute-le de nouveau dans la fenêtre Mods.', 'mods');
    }
    return G('Fichier du jeu abîmé', 'Clique sur « Réparer » pour le retélécharger.', 'reparer');
  }
  if (/EXCEPTION_ACCESS_VIOLATION|A fatal error has been detected by the Java Runtime Environment/i.test(t)) {
    if (/(nvoglv|atio6axx|atioglxx|ig\d+icd|amdxc|nvwgf)/i.test(t)) {
      return G('Plantage du pilote graphique', 'Mets à jour ton pilote graphique, sinon réinitialise l’affichage.', 'video');
    }
    return G('Plantage de Java', 'Mets à jour ton pilote graphique, puis relance.', 'diagnostic');
  }
  if (/Failed to (create|initialize) (OpenGL|GLFW|SDL)|No OpenGL context|Pixel format not accelerated|atio6axx|nvoglv|ig\d+icd/i.test(t)) {
    return G('Pilote graphique', 'Mets à jour ton pilote, ou force la carte dédiée pour Java.', 'video');
  }
  if (/AccessDeniedException|Access is denied|Accès refusé/i.test(t)) {
    return G('Fichier bloqué', 'Vérifie ton antivirus, puis relance.', 'diagnostic');
  }
  if (/shaderpack|Iris.*(failed|error)|Failed to (load|compile) shader/i.test(t) && /\biris\b/i.test(t)) {
    return G('Shader en cause', 'Réinitialise l’affichage pour couper les shaders.', 'video');
  }

  // Le mod fautif, s'il est nomme : le joueur sait au moins ou regarder.
  const who = culprit(t);
  const perso = mine(who?.id);
  if (perso) {
    return G(
      'Un de tes mods fait planter le jeu',
      `Désactive « ${perso} » dans la fenêtre Mods, puis relance.`,
      'mods',
    );
  }
  if (/Incompatible mods? found|Mod resolution failed|Mixin apply .* failed|MixinApplyError/i.test(t)) {
    if (custom.size) {
      return G('Mods incompatibles', `Désactive tes mods personnels${who ? ` (en cause : « ${who.id} »)` : ''}, puis relance.`, 'mods');
    }
    return G('Modpack incompatible', `Envoie le rapport à l’équipe du serveur${who ? ` (en cause : « ${who.id} »)` : ''}.`);
  }
  if (who) {
    if (custom.size) {
      return G('Le jeu a planté', `En cause : « ${who.id} ». Essaie sans tes mods personnels, sinon envoie le rapport à l’équipe.`, 'mods');
    }
    return G('Le jeu a planté', `En cause : « ${who.id} ». Envoie le rapport à l’équipe du serveur.`);
  }
  return null;
}

module.exports = { fromError, fromCrash, culprit };
