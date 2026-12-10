'use strict';
const net = require('node:net');

/**
 * Server List Ping : ce que le client fait quand il affiche une ligne dans la
 * liste des serveurs. Deux paquets a envoyer, un JSON en retour avec le nombre
 * de joueurs, la description et la version.
 *
 * Implemente ici plutot que pris dans une dependance : le protocole tient en
 * cinquante lignes et n'a pas change depuis 2013.
 */
function ping(host, port = 25565, timeout = 4000) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeout);

    let buffer = Buffer.alloc(0);
    const fail = () => { socket.destroy(); resolve(null); };

    socket.on('timeout', fail);
    socket.on('error', fail);

    socket.on('connect', () => {
      const handshake = Buffer.concat([
        varInt(0x00),
        varInt(-1), // version du protocole : -1 signifie "je demande juste le statut"
        varInt(Buffer.byteLength(host)),
        Buffer.from(host, 'utf8'),
        ushort(port),
        varInt(1), // etat suivant : status
      ]);
      socket.write(Buffer.concat([varInt(handshake.length), handshake]));
      socket.write(Buffer.from([0x01, 0x00])); // status request
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        const [length, lengthSize] = readVarInt(buffer, 0);
        if (buffer.length < lengthSize + length) return; // paquet incomplet

        let offset = lengthSize;
        const [, idSize] = readVarInt(buffer, offset);
        offset += idSize;
        const [jsonLength, jsonSize] = readVarInt(buffer, offset);
        offset += jsonSize;

        const json = JSON.parse(buffer.subarray(offset, offset + jsonLength).toString('utf8'));
        socket.destroy();
        resolve({
          online: json.players?.online ?? 0,
          max: json.players?.max ?? 0,
          version: json.version?.name ?? null,
          motd: cleanMotd(json.description),
        });
      } catch {
        // Paquet encore incomplet ou illisible : on attend la suite, le
        // timeout se chargera du cas ou elle ne vient jamais.
      }
    });
  });
}

/** La description peut etre une chaine, un objet texte, ou un arbre de composants. */
function flattenMotd(description) {
  if (!description) return '';
  if (typeof description === 'string') return description;
  let text = description.text || '';
  for (const extra of description.extra || []) text += flattenMotd(extra);
  return text;
}

/** Le nettoyage se fait une fois, sur le texte complet, quelle qu'en soit la forme. */
function cleanMotd(description) {
  return flattenMotd(description).replace(/§./g, '').replace(/[ 	]+/g, ' ').trim() || null;
}

function varInt(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function readVarInt(buffer, offset) {
  let value = 0;
  let size = 0;
  let byte;
  do {
    if (offset + size >= buffer.length) throw new Error('incomplet');
    byte = buffer[offset + size];
    value |= (byte & 0x7f) << (7 * size);
    size++;
    if (size > 5) throw new Error('varint trop long');
  } while (byte & 0x80);
  return [value, size];
}

function ushort(value) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(value);
  return b;
}

module.exports = { ping };
