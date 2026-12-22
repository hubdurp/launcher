// Apercu de l'interface dans un navigateur, sans Electron ni Tauri.
//
//   node tools/apercu/serveur.mjs [port] [dossier du renderer]
//   http://127.0.0.1:4196/?s=nominal
//
// index.html est servi tel quel, politique de securite comprise. Une seule
// difference : faux.js passe avant les autres scripts et pose un
// `window.launcher` aux donnees inventees. Rien d'ici n'est livre.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ICI = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };

export function servir(port = 4196, racine = path.join(ICI, '..', '..', 'src', 'renderer'), hote = '127.0.0.1') {
  const base = path.resolve(racine);
  const serveur = http.createServer(async (req, res) => {
    const chemin = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const envoyer = (corps, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(corps); };
    try {
      if (chemin === '/' || chemin === '/index.html') {
        const html = await fs.readFile(path.join(base, 'index.html'), 'utf8');
        return envoyer(html.replace('<script src="theme.js">', '<script src="/faux.js"></script><script src="theme.js">'), TYPES['.html']);
      }
      if (chemin === '/faux.js') return envoyer(await fs.readFile(path.join(ICI, 'faux.js')), TYPES['.js']);
      const cible = path.resolve(base, `.${chemin}`);
      if (!cible.startsWith(base + path.sep)) throw new Error('hors du dossier');
      envoyer(await fs.readFile(cible), TYPES[path.extname(cible)] || 'application/octet-stream');
    } catch { res.writeHead(chemin === '/favicon.ico' ? 204 : 404); res.end(); }
  });
  return new Promise((ok) => serveur.listen(port, hote, () => ok(serveur)));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2]) || 4196;
  await servir(port, process.argv[3]);
  console.log(`http://127.0.0.1:${port}/?s=nominal`);
}
