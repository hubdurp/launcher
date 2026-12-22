'use strict';

/**
 * Masquage des secrets dans tout texte qui sort du launcher : journal, rapport
 * de plantage, diagnostic copie pour le support.
 *
 * Un joueur colle volontiers son rapport sur Discord pour demander de l'aide.
 * Un jeton qui y figure donne acces a son compte : on les retire tous avant
 * ecriture, quelle que soit leur origine. Certains launchers ecrivent le
 * jeton de rafraichissement Microsoft en clair dans leur journal ; c'est
 * exactement ce qu'on evite ici.
 */
const PATTERNS = [
  // Arguments de lancement du jeu.
  [/(--accessToken\s+)\S+/g, '$1[masqué]'],
  [/(--xuid\s+)\S+/g, '$1[masqué]'],
  // Anciennes versions de Minecraft : « Session ID is token:... ».
  [/(Session ID is token:)[^)\s]+/g, '$1[masqué]'],
  // Champs JSON ou cle=valeur : access_token, refreshToken, id_token...
  [/("?(?:access|refresh|id|client)_?token"?\s*[:=]\s*"?)[^"\s,}&]+/gi, '$1[masqué]'],
  [/(Authorization:\s*(?:Bearer\s+)?|Bearer\s+)[\w.~+/-]+=*/gi, '$1[masqué]'],
  // JWT (jetons du hub, de Minecraft) : trois blocs base64url.
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '[jeton masqué]'],
  // Jeton de rafraichissement Microsoft (M.C5xx_BAY.0.U.-...).
  [/\bM\.C\d{3}_[\w.!*$-]{16,}/g, '[jeton masqué]'],
  // Parametres d'URL sensibles.
  [/([?&](?:code|token|hubToken|state)=)[^&\s]+/gi, '$1[masqué]'],
];

function redact(text) {
  let out = String(text ?? '');
  for (const [re, by] of PATTERNS) out = out.replace(re, by);
  return out;
}

module.exports = { redact };
