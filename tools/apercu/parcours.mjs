// Parcours complets au clavier, avec l'API factice : de l'accueil au jeu,
// fenetres, menus, accueil guide. Chaque ligne dit OK ou RATE.
//
//   node tools/apercu/parcours.mjs [filtre]
import { servir } from './serveur.mjs';
import { ouvrirChrome, pause } from './captures.mjs';

const PORT = 5200 + Math.floor(Math.random() * 400);
const filtre = new RegExp(process.argv[2] || '.');
const lignes = [];
const ACTIF = `(() => { const e = document.activeElement; return e && e !== document.body ? (e.id ? '#' + e.id : (e.getAttribute('aria-label') || e.textContent.trim() || e.className).slice(0, 40)) : ''; })()`;

const PARCOURS = {
  async tabulation(p, note) {
    const vus = [];
    const invisibles = [];
    for (let k = 0; k < 90; k += 1) {
      await p.touche('Tab');
      const e = await p.js(`(() => { const e = document.activeElement; if (!e || e === document.body) return null; const s = getComputedStyle(e); const a = getComputedStyle(e, '::after'); const b = e.nextElementSibling ? getComputedStyle(e.nextElementSibling) : s; const r = e.getBoundingClientRect(); return { n: ${ACTIF}, vu: [s, a, b].some((x) => x.outlineStyle !== 'none' && parseFloat(x.outlineWidth) >= 1), dedans: r.width > 0 && r.bottom > 0 && r.top < innerHeight }; })()`);
      if (!e) break;
      if (!e.vu || !e.dedans) invisibles.push(e.n);
      if (vus.includes(e.n) && vus.length > 10 && e.n === vus[0]) break;
      vus.push(e.n);
    }
    note('le bouton Jouer se rejoint au clavier', vus.some((v) => /^Jouer/.test(v)), `${vus.length} arrets`);
    note('focus toujours visible et a l’ecran', !invisibles.length, invisibles.join(' | '));
  },
  async recherche(p, note) {
    await p.js(`document.querySelector('#btnSettings').focus()`);
    await p.touche('k', { ctrl: true }); await pause(150);
    note('la recherche prend le focus', await p.js(ACTIF) === '#paletteInput');
    for (let k = 0; k < 4; k += 1) await p.touche('Tab');
    note('Tab reste dans la recherche', await p.js(`!document.activeElement || document.activeElement === document.body || Boolean(document.activeElement.closest('#palette'))`), await p.js(ACTIF));
    await p.js(`document.querySelector('#paletteInput').focus()`);
    await p.touche('Escape'); await pause(150);
    note('Echap rend le focus', await p.js(ACTIF) === '#btnSettings', await p.js(ACTIF));
  },
  async menu(p, note) {
    await p.js(`document.querySelector('.tile[data-id="everglades"]').click()`); await pause(400);
    await p.js(`document.querySelector('#btnInstance').focus()`);
    await p.touche('Enter'); await pause(150);
    const un = await p.js(ACTIF);
    await p.touche('ArrowDown');
    const deux = await p.js(ACTIF);
    note('le menu s’ouvre et se parcourt aux fleches', await p.js(`!document.querySelector('#instanceMenu').hidden`) && un !== deux, `${un} > ${deux}`);
    await p.touche('Escape'); await pause(100);
    note('Echap ferme le menu et rend le focus', await p.js(`document.querySelector('#instanceMenu').hidden`) && await p.js(ACTIF) === '#btnInstance', await p.js(ACTIF));
    for (const [b, boite] of [['#btnAccount', '#profil'], ['#btnBell', '#cloche']]) {
      await p.js(`document.querySelector('${b}').focus()`);
      await p.touche('Enter'); await pause(150);
      const dedans = await p.js(`Boolean(document.activeElement.closest('${boite}'))`);
      await p.touche('Escape'); await pause(100);
      note(`${boite} prend puis rend le focus`, dedans && await p.js(ACTIF) === b, await p.js(ACTIF));
    }
  },
  async installer(p, note) {
    await p.js(`window.__appels = []; for (const n of ['pauseInstall', 'cancelInstall', 'play', 'stopGame']) { const f = launcher[n]; try { launcher[n] = (...a) => { window.__appels.push([n, a[0]]); return f(...a); }; } catch {} } select('lastlife')`); await pause(400);
    await p.js(`document.querySelector('#btnPlay').focus()`);
    await p.touche('Enter'); await pause(500);
    note('l’edition se choisit dans une fenetre', await p.js(`Boolean(document.activeElement.closest('.edition-layer'))`), await p.js(ACTIF));
    await p.js(`document.querySelector('#edGo').focus()`); await p.touche('Enter'); await pause(700);
    note('avancement visible, bouton Jouer retire', await p.js(`!document.querySelector('#progressBox').hidden && document.querySelector('#btnPlay').hidden && /%/.test(document.querySelector('#progressPct').textContent)`), await p.js(`document.querySelector('#progressLabel').textContent + ' ' + document.querySelector('#progressPct').textContent`));
    await p.js(`document.querySelector('#progressPause').click()`); await pause(120);
    const enPause = await p.js(`document.querySelector('#progressPause').textContent`);
    await p.js(`document.querySelector('#progressPause').click()`);
    note('Pause et Reprendre', enPause === 'Reprendre' && await p.js(`document.querySelector('#progressPause').textContent`) === 'Pause', enPause);
    await p.js(`document.querySelector('#progressCancel').click()`);
    note('Annuler demande confirmation', await p.js(`document.querySelector('#progressCancel').textContent`) === 'Confirmer');
    await p.js(`document.querySelector('#railHome').click()`); await pause(300);
    note('avancement suivi depuis la bibliotheque', await p.js(`/%/.test(document.querySelector('#sceneSuivi')?.textContent || '') && !document.body.classList.contains('au-repos')`), await p.js(`document.querySelector('#sceneSuivi')?.textContent`));
    await p.js(`select('lastlife')`);
    for (let k = 0; k < 40 && !(await p.js(`!document.querySelector('#btnPlay').hidden && /Jouer/.test(document.querySelector('#btnPlay').textContent)`)); k += 1) await pause(200);
    note('installe, pret a jouer', await p.js(`/Jouer/.test(document.querySelector('#btnPlay').textContent)`), await p.js(`document.querySelector('#btnPlay').textContent`));
    await p.js(`document.querySelector('#btnPlay').click()`);
    for (let k = 0; k < 50 && !(await p.js(`document.querySelector('#btnPlay').classList.contains('ingame')`)); k += 1) await pause(200);
    note('le jeu tourne, bouton Arreter', await p.js(`!document.querySelector('#btnPlay').hidden && /Arr/.test(document.querySelector('#btnPlay').textContent)`), await p.js(`document.querySelector('#btnPlay').textContent`));
    note('annonce lue par les lecteurs d’ecran', await p.js(`document.querySelector('#annonce').textContent.length > 3`), await p.js(`document.querySelector('#annonce').textContent`));
  },
  async guide(p, note) {
    const titres = [];
    for (let k = 0; k < 4; k += 1) {
      titres.push(await p.js(`document.querySelector('#onb h2')?.textContent`));
      note(`etape ${k + 1} : focus dans la fenetre`, await p.js(`Boolean(document.activeElement.closest('#onb'))`), titres[k]);
      await p.js(`document.querySelector('[data-onb="next"]').focus()`); await p.touche('Enter'); await pause(300);
    }
    note('l’accueil guide se termine', await p.js(`document.querySelector('#onb').hidden`), titres.join(' > '));
    note('le reste de la page redevient utilisable', await p.js(`!document.querySelector('#viewApp').inert`));
  },
  async compte(p, note) {
    await p.js(`document.querySelector('[data-ms="ajouter"]').click()`); await pause(300);
    note('le code Microsoft s’affiche sur place', await p.js(`document.querySelector('#homeNow .code-box span')?.textContent`) === 'H4XK9TQZ');
    note('Copier et Annuler proposes', await p.js(`Boolean(document.querySelector('#homeNow .copier') && document.querySelector('#homeNow [data-ms="annuler"]'))`));
  },
  async rafraichir(p, note) {
    await p.js(`document.querySelector('.lc[data-id="elysium"] .carte-lien').focus(); renderHome(); renderRail();`);
    note('un rafraichissement garde le focus', await p.js(`document.activeElement.closest('.lc')?.dataset.id`) === 'elysium', await p.js(ACTIF));
    await p.js(`document.querySelector('#tabFriends').click()`); await pause(600);
    await p.js(`document.querySelectorAll('.amis-ligne .carte-lien')[1].focus()`);
    await p.touche('Enter'); await pause(400);
    note('une conversation s’ouvre au clavier', await p.js(`document.querySelector('[data-champ="message"]')?.placeholder`) === 'Message à Inès' && await p.js(`document.activeElement.matches('[data-champ="message"]')`), await p.js(ACTIF));
  },
  async apparence(p, note) {
    await p.js(`document.querySelector('#btnSettings').click(); document.querySelector('.settings-nav [data-tab="apparence"]').click()`); await pause(300);
    await p.js(`document.querySelector('#settings [data-texte="130"]').click()`); await pause(150);
    note('le texte grandit', await p.js(`document.documentElement.classList.contains('texte-grand')`));
    await p.js(`document.querySelector('#settings [data-preset="emeraude"], #settings [data-preset="clair"]').click()`); await pause(150);
    note('changer de theme garde la taille du texte', await p.js(`hubTheme.get().texte`) === 130, await p.js(`JSON.stringify(hubTheme.get()).slice(0, 80)`));
    note('chaque reglage a un nom', await p.js(`[...document.querySelectorAll('#settings input, #settings select')].filter((e) => !e.getAttribute('aria-label') && !e.labels?.[0]?.textContent.trim()).length`) === 0, await p.js(`[...document.querySelectorAll('#settings input, #settings select')].filter((e) => !e.getAttribute('aria-label') && !e.labels?.[0]?.textContent.trim()).map((e) => e.id || e.className || e.type).join(' ')`));
  },
  async calme(p, note) {
    await p.c('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await p.js(`document.querySelector('#tabNews').click()`); await pause(150);
    note('mouvement reduit : plus rien ne bouge', await p.js(`document.getAnimations().filter((a) => a.playState === 'running' && a.effect.getTiming().duration > 1).length`) === 0, await p.js(`document.getAnimations().filter((a) => a.playState === 'running' && a.effect.getTiming().duration > 1).map((a) => (a.animationName || a.transitionProperty) + ' ' + a.effect.target.className + ' ' + JSON.stringify(a.effect.getTiming().duration)).join(' ; ').slice(0, 300)`));
    await p.c('Emulation.setEmulatedMedia', { features: [] });
  },
};
const SCENARIO = { guide: 'accueil-guide', compte: 'premier-serveur' };

const noms = Object.keys(PARCOURS).filter((n) => filtre.test(n));
const serveurs = await Promise.all(noms.map((_, k) => servir(PORT, undefined, `127.0.0.${k + 1}`)));
const chrome = await ouvrirChrome();
await Promise.all(noms.map(async (n, k) => {
  const p = await chrome.page();
  await p.taille(1180, 720);
  await p.c('Page.navigate', { url: `http://127.0.0.${k + 1}:${PORT}/?s=${SCENARIO[n] || 'nominal'}` });
  await p.charge();
  await pause(1300);
  const note = (quoi, bon, detail = '') => lignes.push(`${bon ? 'OK  ' : 'RATE'} ${n} : ${quoi}${detail ? ` (${detail})` : ''}`);
  try { await PARCOURS[n](p, note); } catch (e) { note('interrompu', false, e.message.split('\n')[0]); }
  if (p.erreurs.length) note('console propre', false, [...new Set(p.erreurs)].join(' ; '));
}));
await chrome.fermer();
for (const s of serveurs) s.close();
console.log(lignes.sort().join('\n'));
process.exit(lignes.some((l) => l.startsWith('RATE')) ? 1 : 0);
