'use strict';
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns').promises;
const { spawn } = require('node:child_process');

/**
 * Diagnostic du poste, pour le joueur bloque et pour celui qui l'aide.
 *
 * Chaque verification est independante, bornee dans le temps, et rend un
 * verdict comprehensible : `ok`, `warn` (a surveiller) ou `ko` (en cause
 * probable). Aucune ne modifie quoi que ce soit.
 */
const TIMEOUT = 8000;

const item = (section, label, status, detail) => ({ section, label, status, detail });

async function probe(url, init = {}) {
  const start = Date.now();
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
  return { res, ms: Date.now() - start };
}

const why = (err) => {
  const code = err?.cause?.code || err?.code;
  if (err?.name === 'TimeoutError') return 'pas de réponse en 8 s';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'adresse introuvable (DNS)';
  if (code === 'ECONNREFUSED') return 'connexion refusée';
  if (code === 'ECONNRESET') return 'connexion coupée';
  if (/certificate|CERT_/i.test(`${code} ${err?.message}`)) return 'certificat refusé (antivirus ou proxy qui inspecte le trafic ?)';
  return err?.message || 'erreur inconnue';
};

/** Un service joignable, avec son temps de reponse. */
async function service(section, label, url, init) {
  try {
    const { res, ms } = await probe(url, init);
    if (res.status >= 500) return item(section, label, 'ko', `répond en erreur (HTTP ${res.status})`);
    return item(section, label, ms > 3000 ? 'warn' : 'ok', `${ms} ms${ms > 3000 ? ', lent' : ''}`);
  } catch (err) {
    return item(section, label, 'ko', why(err));
  }
}

async function internet() {
  try {
    await dns.lookup('hubdurp.fr');
    return item('Réseau', 'Connexion internet', 'ok', 'résolution DNS correcte');
  } catch (err) {
    return item('Réseau', 'Connexion internet', 'ko', why(err));
  }
}

/** Le hub, avec le jeton du launcher : dit aussi si la session est encore reconnue. */
async function hub(hubUrl, token) {
  if (!token) return [item('Comptes', 'Session du HUB', 'ko', 'aucune : reconnectez votre compte Discord')];
  try {
    const { res, ms } = await probe(`${hubUrl}/api/launcher/instances`, { headers: { Authorization: `Bearer ${token}` } });
    const out = [];
    if (res.status === 401) out.push(item('Comptes', 'Session du HUB', 'ko', 'refusée : reconnectez votre compte Discord'));
    else if (res.ok) {
      const { instances = [] } = await res.json().catch(() => ({}));
      out.push(item('Comptes', 'Session du HUB', 'ok', `${instances.length} serveur${instances.length > 1 ? 's' : ''} ouvert${instances.length > 1 ? 's' : ''}`));
    } else out.push(item('Comptes', 'Session du HUB', 'warn', `HTTP ${res.status}`));
    out.push(item('Réseau', 'Site du HUB', ms > 3000 ? 'warn' : 'ok', `${ms} ms`));

    // Une horloge decalee fait refuser les jetons signes : a verifier ici,
    // avec l'heure du serveur qu'on vient d'interroger.
    const server = Date.parse(res.headers.get('date') || '');
    if (server) {
      const skew = Math.round(Math.abs(Date.now() - server) / 1000);
      out.push(skew > 300
        ? item('Système', 'Heure du PC', 'ko', `décalée de ${Math.round(skew / 60)} min : activez la mise à l'heure automatique de Windows`)
        : item('Système', 'Heure du PC', 'ok', 'à l’heure'));
    }
    return out;
  } catch (err) {
    return [item('Réseau', 'Site du HUB', 'ko', why(err))];
  }
}

async function disk(dir) {
  try {
    await fsp.mkdir(dir, { recursive: true });
    const s = await fsp.statfs(dir);
    const freeGb = (s.bavail * s.bsize) / 1024 ** 3;
    const detail = `${freeGb.toFixed(1)} Go libres`;
    if (freeGb < 2) return item('Système', 'Espace disque', 'ko', `${detail} : trop peu pour installer un serveur`);
    if (freeGb < 5) return item('Système', 'Espace disque', 'warn', `${detail} : un gros modpack pourrait ne pas tenir`);
    return item('Système', 'Espace disque', 'ok', detail);
  } catch (err) {
    return item('Système', 'Espace disque', 'warn', why(err));
  }
}

/** Ecrire, renommer, supprimer : ce qu'un antivirus trop zele empeche. */
async function writable(dir) {
  const a = path.join(dir, `.diagnostic-${process.pid}.tmp`);
  const b = `${a}.2`;
  try {
    await fsp.writeFile(a, 'diagnostic');
    await fsp.rename(a, b);
    await fsp.rm(b);
    return item('Système', 'Droits sur le dossier du jeu', 'ok', dir);
  } catch (err) {
    await fsp.rm(a, { force: true }).catch(() => {});
    return item('Système', 'Droits sur le dossier du jeu', 'ko', `${err.code || err.message} : antivirus ou dossier protégé`);
  }
}

function memory(allocatedGb) {
  const total = os.totalmem() / 1024 ** 3;
  const detail = `${allocatedGb} Go alloués sur ${Math.round(total)} Go`;
  if (allocatedGb > total - 2) return item('Système', 'Mémoire', 'ko', `${detail} : trop, Windows n’aura plus assez`);
  if (total < 8) return item('Système', 'Mémoire', 'warn', `${detail} : un PC de moins de 8 Go sera juste pour un modpack`);
  return item('Système', 'Mémoire', 'ok', detail);
}

/** Java installe par le launcher : present, et surtout executable (antivirus). */
function java(javaBin) {
  return new Promise((resolve) => {
    fsp.access(javaBin).then(() => {
      let out = '';
      const p = spawn(javaBin, ['-version'], { windowsHide: true });
      const timer = setTimeout(() => { p.kill(); resolve(item('Jeu', 'Java', 'ko', 'ne répond pas : bloqué par l’antivirus ?')); }, TIMEOUT);
      p.stderr.on('data', (d) => { out += d; });
      p.on('error', (err) => { clearTimeout(timer); resolve(item('Jeu', 'Java', 'ko', `ne démarre pas (${err.code || err.message})`)); });
      p.on('exit', (code) => {
        clearTimeout(timer);
        const version = /version "([^"]+)"/.exec(out)?.[1];
        resolve(code === 0
          ? item('Jeu', 'Java', 'ok', `version ${version || 'inconnue'}`)
          : item('Jeu', 'Java', 'ko', `quitte en erreur (code ${code})`));
      });
    }).catch(() => resolve(item('Jeu', 'Java', 'warn', 'pas encore installé : il le sera au premier lancement')));
  });
}

async function run(ctx) {
  const results = await Promise.all([
    internet(),
    hub(ctx.hubUrl, ctx.hubToken),
    service('Réseau', 'Serveur d’authentification', `${ctx.authUrl}/`),
    service('Réseau', 'Microsoft (comptes premium)', 'https://login.live.com/', { method: 'HEAD', redirect: 'manual' }),
    service('Réseau', 'Mojang (fichiers du jeu)', 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', { method: 'HEAD' }),
    service('Réseau', 'Fabric', 'https://meta.fabricmc.net/v2/versions/loader', { method: 'HEAD' }),
    disk(ctx.dataDir),
    writable(ctx.dataDir),
    Promise.resolve(memory(ctx.ramGb)),
    java(ctx.javaBin),
    Promise.resolve(ctx.accounts),
  ]);
  return results.flat();
}

module.exports = { run };
