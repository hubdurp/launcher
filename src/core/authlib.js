'use strict';
const path = require('node:path');
const fsp = require('node:fs/promises');
const { download, fileHash } = require('./net');

/*
 * Version figee, empreinte comprise. Lire « latest.json » chez yushi.moe revenait
 * a laisser ce site choisir a la fois le jar et l'empreinte qui le valide : un
 * site compromis faisait charger n'importe quel agent Java dans le jeu.
 * Empreinte relevee le 02/12/2026 sur l'API officielle et recoupee avec l'asset
 * de la release GitHub v1.2.8 (yushijinhun/authlib-injector) : identiques.
 * Changer de version = changer ces trois lignes, apres la meme double verification.
 */
const AUTHLIB = {
  version: '1.2.8',
  url: 'https://authlib-injector.yushi.moe/artifact/56/authlib-injector-1.2.8.jar',
  sha256: '9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10',
};

/**
 * authlib-injector est un agent Java qui reecrit a la volee les appels que le
 * jeu adresse aux serveurs de Mojang pour les envoyer vers le notre. C'est ce
 * qui permet de garder online-mode=true cote serveur sans compte Microsoft,
 * et donc d'avoir de vraies sessions verifiees plutot qu'un pseudo declare.
 */
async function ensureAuthlibInjector(dir) {
  // Nom de fichier tire de la constante, jamais d'une reponse du reseau : une
  // version « ../../x » ecrivait hors du dossier des donnees.
  const jar = path.join(dir, `authlib-injector-${AUTHLIB.version}.jar`);
  await download(AUTHLIB.url, jar, { sha256: AUTHLIB.sha256 });
  // Seconde lecture apres coup : on ne lance jamais un agent sans l'avoir
  // soi-meme compare a l'empreinte figee, quoi que rende le telechargement.
  if ((await fileHash(jar, 'sha256')) !== AUTHLIB.sha256) {
    await fsp.rm(jar, { force: true }).catch(() => {});
    throw new Error("authlib-injector refusé : empreinte inattendue");
  }
  return jar;
}

/**
 * Les metadonnees du serveur d'auth, passees au demarrage en base64.
 * Sans ce prefetch, l'agent fait sa propre requete avant que le jeu demarre :
 * une lenteur du serveur d'auth devient une lenteur au lancement.
 */
async function prefetchMetadata(baseUrl) {
  const res = await fetch(baseUrl, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Serveur d'authentification injoignable (HTTP ${res.status})`);
  return Buffer.from(await res.text(), 'utf8').toString('base64');
}

module.exports = { ensureAuthlibInjector, prefetchMetadata };
