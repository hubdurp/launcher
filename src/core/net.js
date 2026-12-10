'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

/** Hash d'un fichier existant. sha1 partout sauf pour notre pack maison (sha256). */
async function fileHash(file, algo = 'sha1') {
  const h = createHash(algo);
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

/**
 * Le fichier local est-il conforme ?
 *
 * `verify: 'size'` s'arrete a l'existence et a la taille. C'est le bon reglage
 * pour les fichiers dont le chemin porte deja l'empreinte, comme les ressources
 * de Minecraft rangees sous `objects/<2 premiers caracteres du hash>/<hash>` :
 * un fichier au bon endroit et a la bonne taille est le bon fichier. Rehasher
 * 461 Mo a chaque lancement coute 18 secondes pour ne rien apprendre.
 *
 * `verify: 'hash'` (defaut) relit tout : c'est ce que fait une reparation.
 */
async function isValid(file, { sha1, sha256, size, verify = 'hash' } = {}) {
  if (!(await exists(file))) return false;
  const st = await fsp.stat(file);
  if (size != null && st.size !== size) return false;
  if (verify === 'size') return size != null;
  if (sha1) return (await fileHash(file, 'sha1')) === sha1;
  if (sha256) return (await fileHash(file, 'sha256')) === sha256;
  return size != null;
}

async function getJSON(url) {
  // Un service de metadonnees qui ne repond pas ne doit pas figer l'etape : delai, puis un second essai.
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} sur ${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`${new URL(url).host} ne repond pas (${lastErr.message})`);
}

/**
 * Télécharge vers un .part puis renomme : une coupure de courant ne laisse
 * jamais un fichier tronqué que le hash validerait par accident.
 */
async function download(url, dest, opts = {}) {
  const { sha1, sha256, size, retries = 4, onBytes, verify, headers, track, stallMs = STALL_ABORT_MS } = opts;
  // La verification allegee ne vaut que pour un fichier deja present : ce qui
  // arrive par le reseau est toujours controle par son empreinte, plus bas.
  await attendreReprise();
  if (await isValid(dest, { sha1, sha256, size, verify })) return false;

  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  const meta = `${tmp}.meta`;
  // Reprise : ce qui est deja sur le disque n'est pas redemande. Elle n'est
  // sure que si l'on peut prouver que le fichier distant est le meme : par son
  // empreinte (controlee a la fin), ou par l'etiquette que le serveur lui donne
  // (ETag, date), renvoyee dans If-Range. Sans l'une ni l'autre, on repart de zero.
  const hashed = Boolean(sha1 || sha256);
  let validator = hashed ? null : await fsp.readFile(meta, 'utf8').catch(() => null);
  let lastErr;
  let reconnexions = 0;

  for (let attempt = 0; attempt <= retries; attempt++) {
    // Sans garde, une connexion qui cesse d'envoyer sans se fermer (Wi-Fi qui
    // decroche, box qui redemarre) laissait le telechargement attendre sans
    // fin : la barre restait figee et rien n'echouait jamais. Le delai court
    // des la demande et repart a chaque morceau recu.
    const guard = new AbortController();
    let stall;
    const arm = () => {
      clearTimeout(stall);
      stall = setTimeout(() => (enPause ? arm() : guard.abort(new Error('connexion sans reponse'))), stallMs);
    };
    let keep = false; // garder le .part pour la tentative suivante
    // Garde de lenteur : la garde ci-dessus ne voit qu'une connexion muette.
    // Un noeud de CDN qui envoie quelques Ko/s ne declenchait jamais rien, et
    // le joueur attendait une heure (26.3.jar a 8 Ko/s, signale le 10/12)
    // alors qu'une nouvelle connexion tombe souvent sur un noeud rapide.
    let lent;
    let fenetre = []; // [instant, octets] sur la derniere fenetre de mesure
    let debut = 0;
    let recus = 0;
    let attendu = 0;
    try {
      let have = hashed || validator ? ((await fsp.stat(tmp).catch(() => null))?.size || 0) : 0;
      if (have < RESUME_MIN || (size != null && have >= size)) have = 0;
      const ask = { ...headers };
      if (have) {
        ask.Range = `bytes=${have}-`;
        if (validator) ask['If-Range'] = validator;
      }

      arm();
      const res = await fetch(url, { headers: ask, signal: guard.signal });
      if (res.status === 416) {
        // Le morceau garde ne correspond plus a rien : on l'oublie et on recommence.
        await forget(tmp, meta);
        validator = null;
        throw new Error('reprise refusee');
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        // Refus ou fichier absent : reessayer ne changera rien.
        err.final = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        throw err;
      }

      // 206 : le serveur envoie la suite. 200 : il renvoie tout (fichier change, ou reprise non geree).
      const range = /^bytes (\d+)-\d+\/(\d+|\*)/.exec(res.headers.get('content-range') || '');
      const resumed = res.status === 206 && have > 0 && range && Number(range[1]) === have;
      if (res.status === 206 && !resumed) throw new Error('reponse partielle inattendue');
      if (!resumed) have = 0;

      if (!hashed) {
        const etag = res.headers.get('etag');
        validator = (etag && !etag.startsWith('W/') ? etag : null) || res.headers.get('last-modified') || null;
        if (validator) await fsp.writeFile(meta, validator).catch(() => {});
        else await fsp.rm(meta, { force: true });
      }

      const length = Number(res.headers.get('content-length')) || 0;
      const total = size ?? (resumed && range[2] !== '*' ? Number(range[2]) : length ? have + length : 0);
      track?.begin(total, have, path.basename(dest));
      keep = hashed || Boolean(validator);
      attendu = total ? total - have : 0;
      debut = Date.now();
      if (reconnexions < SLOW_RECONNECTS) {
        lent = setInterval(() => {
          const t = Date.now();
          fenetre = fenetre.filter(([at]) => t - at <= SLOW_WINDOW_MS);
          if (enPause) { debut = t; fenetre = []; return; }
          if (t - debut < SLOW_WINDOW_MS) return;
          // Un petit reste finit plus vite tel quel qu'avec une nouvelle connexion.
          if (!attendu || attendu - recus < SLOW_MIN_LEFT) return;
          // La limite choisie par le joueur n'est pas une lenteur du reseau.
          if (debit && debit < SLOW_BPS * 2) return;
          const octets = fenetre.reduce((n, [, b]) => n + b, 0);
          if (octets / (SLOW_WINDOW_MS / 1000) < SLOW_BPS) {
            const err = new Error('connexion trop lente');
            err.lent = true;
            guard.abort(err);
          }
        }, 1000);
        lent.unref?.();
      }
      const out = fs.createWriteStream(tmp, { flags: resumed ? 'a' : 'w' });
      const src = Readable.fromWeb(res.body);
      src.on('data', (c) => {
        arm(); onBytes?.(c.length); track?.add(c.length);
        recus += c.length; fenetre.push([Date.now(), c.length]);
      });
      await pipeline(src, limiteur(), out, { signal: guard.signal });
      clearTimeout(stall);
      clearInterval(lent);

      if (sha1 || sha256) {
        const algo = sha1 ? 'sha1' : 'sha256';
        const got = await fileHash(tmp, algo);
        // Un morceau repris a tort donnerait un fichier faux : il ne sert plus.
        if (got !== (sha1 || sha256)) { keep = false; throw new Error(`hash ${algo} invalide`); }
      }
      await replaceFile(tmp, dest);
      await fsp.rm(meta, { force: true });
      track?.end();
      return true;
    } catch (err) {
      clearTimeout(stall);
      clearInterval(lent);
      lastErr = guard.signal.aborted ? guard.signal.reason : err;
      if (!keep || lastErr.final) await forget(tmp, meta);
      if (lastErr.final) break;
      if (lastErr.lent) {
        // Nouvelle connexion tout de suite, sans entamer les essais reserves aux vraies pannes.
        reconnexions++;
        track?.slow?.();
        attempt--;
        continue;
      }
      if (attempt < retries) await sleep(400 * 2 ** attempt);
    }
  }
  track?.end();
  throw new Error(`Echec du telechargement de ${url} : ${lastErr.message}`);
}

/** En dessous, reprendre ne fait rien gagner : on redemande le fichier entier. */
const RESUME_MIN = 1048576;

async function forget(tmp, meta) {
  await fsp.rm(tmp, { force: true });
  await fsp.rm(meta, { force: true });
}

/** Delai sans aucun octet au-dela duquel une tentative est abandonnee et relancee. */
const STALL_ABORT_MS = 30000;

/*
 * Garde de lenteur. Sous SLOW_BPS en moyenne sur SLOW_WINDOW_MS, avec encore
 * SLOW_MIN_LEFT a recevoir, la connexion est remplacee. Au plus SLOW_RECONNECTS
 * fois par fichier : une connexion vraiment lente doit finir au debit qu'elle a,
 * sans boucler.
 */
const SLOW_BPS = 64 * 1024;
const SLOW_WINDOW_MS = 20000;
const SLOW_MIN_LEFT = 4 * 1048576;
const SLOW_RECONNECTS = 3;

/** Windows verrouille les fichiers ouverts : EBUSY/EPERM meritent un retry. */
async function replaceFile(tmp, dest, retries = 5) {
  for (let i = 0; i <= retries; i++) {
    try { await fsp.rename(tmp, dest); return; }
    catch (err) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(err.code) || i === retries) throw err;
      await sleep(250 * (i + 1));
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Limiteur de concurrence minimal, sans dependance. */
function pool(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

/** Execute les taches avec une limite, en signalant chaque unite terminee. */
async function runAll(tasks, limit, onDone) {
  const run = pool(limit);
  let done = 0;
  await Promise.all(tasks.map((t) => run(async () => {
    const r = await t();
    if (onDone) onDone(++done, tasks.length);
    return r;
  })));
}

/*
 * Limite de vitesse choisie par le joueur, en octets par seconde (0 : aucune).
 * Un seul compte pour tous les telechargements en parallele : la limite vaut
 * pour le launcher entier, pas pour chaque fichier.
 */
let debit = 0;
let credit = 0;
let dernier = Date.now();

function setSpeedLimit(octetsParSeconde) {
  debit = Math.max(0, Number(octetsParSeconde) || 0);
  credit = 0;
  dernier = Date.now();
}

async function prendre(n) {
  if (!debit) return;
  for (;;) {
    const now = Date.now();
    // Une seconde de credit au plus : une pause ne s'accumule pas en rafale.
    credit = Math.min(debit, credit + ((now - dernier) / 1000) * debit);
    dernier = now;
    if (credit >= n || credit >= debit) { credit -= n; return; }
    await sleep(Math.min(1000, Math.ceil(((n - credit) / debit) * 1000)));
  }
}

const limiteur = () => new Transform({
  transform(chunk, _enc, done) { attendreReprise().then(() => prendre(chunk.length)).then(() => done(null, chunk), done); },
});

/*
 * Pause et annulation, demandees depuis le tiroir des telechargements. Elles
 * valent pour tous les telechargements en cours : une installation entiere se
 * met en pause ou s'arrete d'un coup.
 */
let enPause = false;
let annule = false;

function setPaused(v) { enPause = Boolean(v); }
function cancelDownloads() { annule = true; }
function resetDownloads() { annule = false; enPause = false; }
const downloadsCancelled = () => annule;

async function attendreReprise() {
  while (enPause && !annule) await sleep(200);
  if (annule) {
    const err = new Error('Téléchargement annulé');
    err.final = true;
    err.annule = true;
    throw err;
  }
}

module.exports = { fileHash, exists, isValid, getJSON, download, pool, runAll, sleep, setSpeedLimit, setPaused, cancelDownloads, resetDownloads, downloadsCancelled };
