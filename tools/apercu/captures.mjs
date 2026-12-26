// Captures de l'interface, ecran par ecran, avec l'API factice.
//
//   node tools/apercu/captures.mjs <dossier de sortie> [filtre] [--renderer=<dossier>] [--mac]
//
// Pilote un Chrome sans fenetre par son protocole de debogage : aucune
// dependance a installer. Releve aussi les erreurs de console de chaque ecran.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { servir } from './serveur.mjs';
import { ECRANS } from './ecrans.mjs';

const args = process.argv.slice(2);
const option = (n) => args.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
const [sortie = 'captures', filtre = ''] = args.filter((a) => !a.startsWith('--'));
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const TAILLES = { n: [1180, 720], m: [1000, 640] };
const PORT = 4300 + Math.floor(Math.random() * 500);

export async function ouvrirChrome() {
  const profil = await fs.mkdtemp(path.join(os.tmpdir(), 'apercu-'));
  const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profil}`, '--hide-scrollbars=false', '--no-first-run', '--force-device-scale-factor=1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const adresse = await new Promise((ok, non) => {
    let t = '';
    proc.stderr.on('data', (d) => { t += d; const m = /DevTools listening on (ws:\S+)/.exec(t); if (m) ok(m[1]); });
    proc.on('exit', () => non(new Error('Chrome ne demarre pas')));
  });
  const ws = new WebSocket(adresse);
  await new Promise((ok) => { ws.onopen = ok; });
  let n = 0;
  const attente = new Map();
  const ecoute = new Set();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { const a = attente.get(m.id); attente.delete(m.id); m.error ? a.non(new Error(m.error.message)) : a.ok(m.result); } else for (const f of ecoute) f(m);
  };
  const cdp = (method, params = {}, sessionId) => new Promise((ok, non) => { n += 1; attente.set(n, { ok, non }); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });
  return {
    async page() {
      const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
      const c = (m, p) => cdp(m, p, sessionId);
      const erreurs = [];
      ecoute.add((m) => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Runtime.exceptionThrown') erreurs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
        if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') erreurs.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
        // Les tetes de joueurs viennent d'un site externe : leur absence n'est pas un defaut de l'interface.
        if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/crafthead/.test(m.params.entry.url || '')) erreurs.push(`${m.params.entry.text} ${m.params.entry.url || ''}`);
      });
      for (const d of ['Page', 'Runtime', 'Log']) await c(`${d}.enable`);
      await c('Emulation.setFocusEmulationEnabled', { enabled: true });
      return {
        c, erreurs,
        js: async (expression) => { const r = await c('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; },
        /** Attend la page et ses feuilles de style : a plusieurs de front, le delai varie. */
        charge: async () => { for (let k = 0; k < 60; k += 1) { if (await c('Runtime.evaluate', { expression: "document.readyState === 'complete' && location.search !== '' && document.styleSheets.length > 0", returnByValue: true }).then((r) => r.result.value, () => false)) return; await pause(100); } },
        touche: async (key, o = {}) => { const code = { Tab: 9, Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, ' ': 32 }[key] || key.toUpperCase().charCodeAt(0); const p = { key, code: key === ' ' ? 'Space' : key.length === 1 ? `Key${key.toUpperCase()}` : key, windowsVirtualKeyCode: code, modifiers: (o.maj ? 8 : 0) | (o.ctrl ? 2 : 0), text: key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined }; await c('Input.dispatchKeyEvent', { type: 'keyDown', ...p }); await c('Input.dispatchKeyEvent', { type: 'keyUp', ...p, text: undefined }); },
        taille: (w, h) => c('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }),
        // Six onglets de front : les animations y avancent au ralenti. On photographie l'etat d'arrivee.
        image: async (f) => { await c('Runtime.evaluate', { expression: 'document.getAnimations().forEach((a) => { try { a.finish(); } catch { /* boucle sans fin */ } })' }); const { data } = await c('Page.captureScreenshot', { format: 'png' }); await fs.writeFile(f, Buffer.from(data, 'base64')); },
      };
    },
    fermer: async () => { ws.close(); proc.kill(); await new Promise((ok) => setTimeout(ok, 400)); await fs.rm(profil, { recursive: true, force: true }).catch(() => {}); },
  };
}

export const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

if (process.argv[1].endsWith('captures.mjs')) {
  await fs.mkdir(sortie, { recursive: true });
  const ONGLETS = 6;
  const serveurs = await Promise.all(Array.from({ length: ONGLETS }, (_, k) => servir(PORT, option('renderer'), `127.0.0.${k + 1}`)));
  const chrome = await ouvrirChrome();
  const liste = ECRANS.filter(([nom]) => !filtre || new RegExp(filtre).test(nom))
    .flatMap((e) => Object.entries(TAILLES).filter(([t]) => !option('taille') || option('taille') === t).map((t) => [e, t]));
  let ko = 0;
  // Plusieurs onglets de front : chacun a son scenario, seul le stockage local est
  // commun, d'ou une adresse d'hote differente par onglet (127.0.0.1, .2, .3...).
  await Promise.all(Array.from({ length: ONGLETS }, async (_, k) => {
    const p = await chrome.page();
    if (args.includes('--mac')) await p.c('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)' });
    for (let suite = liste.shift(); suite; suite = liste.shift()) {
      const [[nom, scenario, geste, o = {}], [suffixe, [w, h]]] = suite;
      p.erreurs.length = 0;
      await p.taille(w, h);
      await p.c('Page.navigate', { url: `http://127.0.0.${k + 1}:${PORT}/?s=${scenario}${option('theme') || o.theme ? `&theme=${option('theme') || o.theme}` : ''}${option('zoom') ? `&zoom=${option('zoom')}` : ''}` });
      await p.charge();
      await pause(1100);
      try { if (geste) { await p.js(`(async () => { const $$ = (s) => document.querySelector(s); const clic = (s) => $$(s).click(); const pause = (ms) => new Promise((ok) => setTimeout(ok, ms)); ${geste} })()`); await pause(o.attente || 900); } } catch (e) { p.erreurs.push(`geste : ${e.message}`); }
      await p.image(path.join(sortie, `${nom}-${suffixe}.png`));
      if (p.erreurs.length) { ko += 1; console.log(`${nom}-${suffixe} :\n  ${[...new Set(p.erreurs)].join('\n  ')}`); }
    }
  }));
  await chrome.fermer();
  for (const s of serveurs) s.close();
  console.log(ko ? `${ko} ecran(s) avec erreurs` : 'Aucune erreur en console');
}
