'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');
const { flattenArgs } = require('./rules');

const LAUNCHER_NAME = 'launcher';
const LAUNCHER_VERSION = '0.1.0';

/**
 * Substitue les ${placeholders} des metadonnees Mojang.
 * Tout ce que le jeu recoit passe par la : rien n'est concatene a la main.
 */
function substitute(args, vars) {
  return args.map((a) => a.replace(/\$\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m)));
}

function buildArgs(installed, account, opts = {}) {
  const { paths, version, assetIndexId, classpath, authlib } = installed;
  const sep = process.platform === 'win32' ? ';' : ':';

  const vars = {
    auth_player_name: account.username,
    auth_uuid: account.uuid,
    auth_access_token: account.accessToken,
    auth_xuid: account.xuid || '0',
    clientid: account.clientId || '0',
    user_type: account.type || 'msa',
    version_name: version.id,
    version_type: 'release',
    game_directory: paths.instance,
    assets_root: paths.assets,
    assets_index_name: assetIndexId,
    natives_directory: paths.natives,
    launcher_name: LAUNCHER_NAME,
    launcher_version: LAUNCHER_VERSION,
    classpath: classpath.join(sep),
    resolution_width: opts.width || 1280,
    resolution_height: opts.height || 720,
  };

  const features = {
    has_custom_resolution: Boolean(opts.width && opts.height),
    is_demo_user: false,
    has_quick_plays_support: false,
  };

  const memory = [
    `-Xms${opts.minRam || 2}G`,
    `-Xmx${opts.maxRam || 6}G`,
  ];
  // G1 reste le meilleur compromis pour un client moddé : pauses courtes, heap stable.
  // ZGC, au choix du joueur, lisse encore les saccades a partir de 8 Go.
  const javaVersion = Number(version.javaVersion?.majorVersion) || 21;
  const gc = opts.gc === 'zgc'
    ? ['-XX:+UseZGC', ...(javaVersion < 23 ? ['-XX:+ZGenerational'] : [])]
    : [
        '-XX:+UnlockExperimentalVMOptions',
        '-XX:+UseG1GC',
        '-XX:G1NewSizePercent=20',
        '-XX:G1ReservePercent=20',
        '-XX:MaxGCPauseMillis=50',
        '-XX:G1HeapRegionSize=32M',
      ];

  // Ferme l'injection a chaud : sans ces deux options, n'importe quel programme
  // peut s'attacher a la JVM du jeu et y charger un agent qui reecrit les classes
  // en cours de partie. Les agents passes au demarrage (authlib ci-dessous) ne
  // sont pas concernes. La vigie du core verifie que ces options sont bien la.
  // EnableDynamicAgentLoading n'existe qu'a partir de Java 21 : une JVM plus
  // ancienne refuse de demarrer sur une option qu'elle ne connait pas.
  const javaMajeur = Number(version.javaVersion?.majorVersion) || 21;
  const antiAttach = opts.vigie ? ['-XX:+DisableAttachMechanism'] : [];
  if (opts.vigie && javaMajeur >= 21) antiAttach.push('-XX:-EnableDynamicAgentLoading');

  // L'agent doit etre charge avant tout le reste : il reecrit les classes
  // d'authentification du jeu au moment ou elles sont chargees.
  const agent = authlib
    ? [
        `-javaagent:${authlib.jar}=${authlib.url}`,
        `-Dauthlibinjector.yggdrasil.prefetched=${authlib.prefetched}`,
      ]
    : [];

  // Mods propres au launcher, charges a cote du modpack sans le toucher, et
  // titre de la fenetre qu'ils appliquent. Encode en URL : la ligne de commande
  // de Windows passe par la page de code du systeme, ou les accents se perdent.
  const hub = [];
  if (opts.addMods?.length) hub.push(`-Dfabric.addMods=${opts.addMods.join(sep)}`);
  if (opts.windowTitle) hub.push(`-Dhubdurp.windowTitle=${encodeURIComponent(opts.windowTitle)}`);

  const jvm = substitute(flattenArgs(version.arguments.jvm, features), vars);
  const game = substitute(flattenArgs(version.arguments.game, features), vars);

  return [...memory, ...gc, ...antiAttach, ...agent, ...hub, ...jvm, version.mainClass, ...game];
}

// La JVM lit ces variables en plus de sa ligne de commande : y glisser un
// -javaagent suffirait a charger une triche au demarrage sans toucher au launcher.
const JAVA_ENV_OPTIONS = ['JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS'];

/**
 * Environnement du jeu sans les variables d'options Java. La comparaison ignore
 * la casse : sous Windows, Java_Tool_Options est la meme variable.
 */
function gameEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!JAVA_ENV_OPTIONS.includes(key.toUpperCase())) out[key] = value;
  }
  return out;
}

/**
 * Messages que seule la JVM ecrit, et seulement quand quelque chose s'est greffe
 * sur le jeu. Avec les options et l'environnement ci-dessus, aucun ne doit jamais
 * apparaitre : un seul suffit a dire que le jeu n'est plus dans l'etat lance.
 *
 * Ancres en debut de ligne : le journal de Minecraft prefixe chaque ligne par
 * [heure] [thread/NIVEAU], tchat compris. Un joueur qui ecrit ces phrases dans le
 * tchat ne peut donc pas faire signaler les autres.
 */
const SIGNALS = [
  // JEP 451 : agent Java ou JVMTI charge a chaud par l'Attach API.
  { id: 'agent-dynamique', re: /^WARNING: A (?:Java|JVM TI) agent has been loaded dynamically/ },
  // Options lues dans l'environnement malgre le filtrage de gameEnv().
  { id: 'options-environnement', re: /^(?:NOTE: )?Picked up (?:JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS)/ },
  // Debogueur JDWP : permet de lire et modifier n'importe quelle valeur du jeu.
  { id: 'debogueur', re: /^Listening for transport \w+ at address/ },
];

/**
 * Lit la sortie du jeu ligne par ligne, en recollant les lignes coupees entre
 * deux paquets, et signale chaque type de message une seule fois.
 */
function signalWatcher(onSignal) {
  let carry = '';
  const seen = new Set();
  const found = [];
  const check = (line) => {
    for (const s of SIGNALS) {
      if (seen.has(s.id) || !s.re.test(line)) continue;
      seen.add(s.id);
      const signal = { id: s.id, line: line.slice(0, 300), at: Date.now() };
      found.push(signal);
      onSignal?.(signal);
    }
  };
  return {
    found,
    feed(text) {
      const lines = (carry + text).split(/\r?\n/);
      carry = lines.pop();
      // Une ligne sans fin ne doit pas grossir sans limite.
      if (carry.length > 4096) carry = carry.slice(-4096);
      lines.forEach(check);
    },
    flush() { if (carry) check(carry); carry = ''; },
  };
}

/**
 * Lance le jeu et surveille sa sortie. Le crash report est capture au vol :
 * c'est ce qui evite au joueur d'aller chercher un fichier dans %APPDATA%.
 */
function launch(installed, account, opts = {}) {
  const args = buildArgs(installed, account, opts);
  const child = spawn(installed.javaBin, args, {
    cwd: installed.paths.instance,
    // Hors vigie, l'environnement du joueur passe tel quel, comme avant.
    env: opts.vigie ? gameEnv() : process.env,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let crash = null;
  let capturing = false;
  const tail = [];

  const read = (chunk) => {
    const text = String(chunk);
    for (const line of text.split(/\r?\n/)) {
      tail.push(line);
      if (tail.length > 200) tail.shift();
      if (line.includes('---- Minecraft Crash Report ----')) { capturing = true; crash = ''; }
      if (capturing) crash += line + '\n';
    }
    opts.onLog?.(text);
  };

  // Les avertissements de la JVM sortent sur stderr, l'annonce de JDWP sur stdout :
  // chaque flux a son propre veilleur pour ne pas recoller deux flux entre eux.
  const watchOut = signalWatcher(opts.onSignal);
  const watchErr = signalWatcher(opts.onSignal);

  child.stdout.on('data', (chunk) => { watchOut.feed(String(chunk)); read(chunk); });
  child.stderr.on('data', (chunk) => { watchErr.feed(String(chunk)); read(chunk); });

  const done = new Promise((resolve) => {
    child.on('exit', (code) => resolve({
      code,
      signals: (watchOut.flush(), watchErr.flush(), [...watchOut.found, ...watchErr.found]),
      crash,
      explanation: explain(crash),
      // Sans crash report exploitable, les dernieres lignes valent mieux que rien.
      tail: crash ? null : tail.join('\n'),
    }));
  });

  return { pid: child.pid, child, done, args };
}

/**
 * Certains crashs ont une cause connue que leur message ne laisse pas deviner.
 * Les traduire ici evite de relire une pile d'appels Java pour rien.
 */
function explain(crash) {
  if (!crash) return null;

  if (crash.includes('trying to load net.fabricmc.loader.impl.FabricLoaderImpl from target class loader')) {
    return "Fabric n'a pas reconnu ses propres bibliotheques dans le classpath. "
      + "Cela arrive quand le dossier de donnees est redirige par un conteneur "
      + "(application empaquetee MSIX, Flatpak, Snap) : le meme fichier existe alors "
      + "sous deux chemins. Definir LAUNCHER_DATA_DIR vers un dossier hors de "
      + "%APPDATA%, ou lancer le launcher hors de ce conteneur.";
  }

  if (/java\.lang\.OutOfMemoryError/.test(crash)) {
    return 'Memoire insuffisante : augmenter la memoire allouee dans les parametres.';
  }

  if (/Failed to (create|initialize) (OpenGL|GLFW|SDL)|No OpenGL context|Pixel format not accelerated/i.test(crash)) {
    return 'Le pilote graphique a refuse de demarrer le rendu : mettre a jour le pilote, '
      + 'ou verifier que le jeu utilise bien la carte dediee.';
  }

  return null;
}

module.exports = { launch, buildArgs, substitute, explain, gameEnv, signalWatcher };
