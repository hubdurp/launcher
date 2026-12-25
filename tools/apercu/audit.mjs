// Controle d'accessibilite des ecrans : contraste WCAG AA, noms des controles,
// cibles d'au moins 24 px, elements cliquables hors d'atteinte du clavier.
//
//   node tools/apercu/audit.mjs [filtre] [--renderer=<dossier>] [--theme=<id>] [--taille=<largeur>x<hauteur>]
import { servir } from './serveur.mjs';
import { ECRANS } from './ecrans.mjs';
import { ouvrirChrome, pause } from './captures.mjs';

const args = process.argv.slice(2);
const option = (n) => args.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
const filtre = args.find((a) => !a.startsWith('--')) || '';
const [LARGEUR, HAUTEUR] = (option('taille') || '1180x720').split('x').map(Number);
const PORT = 4900 + Math.floor(Math.random() * 90);
const ONGLETS = 6;

/* Execute dans la page. Un texte pose sur une image n'est pas mesure : a juger sur capture. */
function releve() {
  const nombres = (t) => t.split(/[ ,/]+/).filter(Boolean).map(Number);
  const lire = (c) => {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (m) { const v = nombres(m[1]); return [v[0], v[1], v[2], v[3] ?? 1]; }
    const s = /color\(srgb ([^)]+)\)/.exec(c);
    if (s) { const v = nombres(s[1]); return [v[0] * 255, v[1] * 255, v[2] * 255, v[3] ?? 1]; }
    return [0, 0, 0, 0];
  };
  const hexa = (h) => { const v = (h.trim().replace('#', '').match(/../g) || ['0', '0', '0']).map((x) => parseInt(x, 16)); return [v[0], v[1], v[2], 1]; };
  const sur = (a, b) => [0, 1, 2].map((i) => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const lum = (c) => {
    const [r, g, b] = c.map((v) => { const n = v / 255; return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const rapport = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > innerHeight || el.closest('[inert]')) return false;
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const dessus = (el) => {
    const r = el.getBoundingClientRect();
    const e = document.elementFromPoint(Math.min(innerWidth - 1, r.left + r.width / 2), Math.min(innerHeight - 1, r.top + r.height / 2));
    return Boolean(e) && (el.contains(e) || e.contains(el));
  };
  const nom = (el) => {
    const classes = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    return [el.tagName.toLowerCase(), el.id ? `#${el.id}` : '', ...classes.map((c) => `.${c}`)].join('');
  };
  // Mesure sur l'etat d'arrivee, pas au milieu d'une transition.
  document.getAnimations().forEach((a) => { try { a.finish(); } catch { /* boucle sans fin */ } });
  const out = [];
  const base = hexa(getComputedStyle(document.documentElement).getPropertyValue('--th-base') || '#000000');
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const vus = new Set();
  while (w.nextNode()) {
    const el = w.currentNode.parentElement;
    const texte = w.currentNode.data.trim();
    if (!texte || vus.has(el) || !visible(el) || !dessus(el) || el.closest('svg, script, option, :disabled')) continue;
    vus.add(el);
    let image = false;
    let op = 1;
    const pile = [];
    for (let n = el; n; n = n.parentElement) {
      const c = getComputedStyle(n);
      op *= Number(c.opacity);
      const b = lire(c.backgroundColor);
      pile.push(b);
      if (/url\(/.test(c.backgroundImage) || n.matches('.df, .scene, [data-image]')) image = true;
      if (b[3] === 1) break;
    }
    const s = getComputedStyle(el);
    const px = parseFloat(s.fontSize);
    if (px < 11.5) out.push(`texte de ${px} px ${nom(el)}`);
    if (image) continue;
    const fond = pile.reverse().reduce((acc, c) => sur(c, acc), base);
    const t = lire(s.color);
    t[3] *= op;
    const r = rapport(sur(t, fond), fond);
    const grand = px >= 24 || (px >= 18.66 && Number(s.fontWeight) >= 700);
    if (r < (grand ? 3 : 4.5) - 0.02) out.push(`contraste ${r.toFixed(2)} ${nom(el)} « ${texte.slice(0, 28)} »`);
  }
  for (const el of document.querySelectorAll('button, input, select, textarea, a[href], [role="button"], [tabindex]')) {
    if (!visible(el) || !dessus(el)) continue;
    const r = el.getBoundingClientRect();
    if (Math.min(r.width, r.height) < 23.5 && !el.closest('label') && !el.matches('.carte-lien') && el.tabIndex >= 0) out.push(`cible ${Math.round(r.width)}x${Math.round(r.height)} ${nom(el)}`);
    const champ = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    const titre = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.title || el.labels?.[0]?.textContent.trim() || (champ ? '' : el.textContent.trim());
    if (!titre && el.tabIndex >= 0) out.push(`sans nom ${nom(el)}`);
  }
  for (const el of document.querySelectorAll('article, div, li')) {
    if (el.onclick && el.tabIndex < 0 && visible(el) && dessus(el) && getComputedStyle(el).cursor === 'pointer' && !el.querySelector('.carte-lien')) out.push(`clic sans clavier ${nom(el)}`);
  }
  if (document.documentElement.scrollWidth > innerWidth) out.push('page plus large que la fenetre');
  const st = document.querySelector('.stage');
  if (st && st.offsetParent !== null && st.scrollWidth > st.clientWidth + 1) out.push(`scene plus large de ${st.scrollWidth - st.clientWidth} px`);
  return [...new Set(out)];
}

const serveurs = await Promise.all(Array.from({ length: ONGLETS }, (_, k) => servir(PORT, option('renderer'), `127.0.0.${k + 1}`)));
const chrome = await ouvrirChrome();
const liste = ECRANS.filter(([n]) => new RegExp(filtre).test(n));
const total = new Map();
const OUTILS = 'const $$ = (s) => document.querySelector(s); const clic = (s) => $$(s).click(); const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));';
await Promise.all(Array.from({ length: ONGLETS }, async (_, k) => {
  const p = await chrome.page();
  await p.taille(LARGEUR, HAUTEUR);
  await p.c('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  for (let e = liste.shift(); e; e = liste.shift()) {
    const [n, scenario, geste, o = {}] = e;
    const theme = option('theme') || o.theme;
    await p.c('Page.navigate', { url: `http://127.0.0.${k + 1}:${PORT}/?s=${scenario}${theme ? `&theme=${theme}` : ''}${option('zoom') ? `&zoom=${option('zoom')}` : ''}` });
    await p.charge();
    await pause(900);
    if (geste) { await p.js(`(async () => { ${OUTILS} ${geste} })()`).catch(() => {}); await pause(800); }
    for (const l of await p.js(`(${releve})()`)) { if (!total.has(l)) total.set(l, []); total.get(l).push(n.slice(0, 2)); }
  }
}));
await chrome.fermer();
for (const s of serveurs) s.close();
for (const [l, ou] of [...total].sort()) console.log(`${l}  [${ou.sort().join(' ')}]`);
console.log(`${total.size} constat(s)`);
