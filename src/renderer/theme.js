'use strict';
/*
 * Themes du launcher. Un theme tient en trois couleurs (fond, cartes, accent),
 * un degrade de fond et un style de surface ; tout le reste de la palette
 * (textes, bordures, survols, encre sur l'accent) s'en deduit. Charge avant
 * app.js : la fenetre s'ouvre directement aux bonnes couleurs.
 */
(() => {
  const KEY = 'hub.theme';

  // Avant le premier affichage : macOS pose ses pastilles sur la barre du haut.
  document.documentElement.classList.toggle('mac', /Macintosh/.test(navigator.userAgent));

  /* Themes proposes au joueur ; le studio permet de les retoucher. */
  const PRESETS = [
    // En tete : le theme de depart, et le repli de tout theme inconnu.
    { id: 'hub', name: 'Hub', base: '#0f1719', surface: '#172225', accent: '#96e9e6', gradient: 'radial', gStart: '#1f474a', gEnd: '#0f1719', angle: 135, strength: 60, surfaceStyle: 'tinted' },
    { id: 'defaut', name: 'Gris foncé', base: '#171717', surface: '#000000', accent: '#ffffff', gradient: 'linear', gStart: '#000000', gEnd: '#121212', angle: 135, strength: 65, surfaceStyle: 'tinted' },
    { id: 'clair', name: 'Gris clair', base: '#efefef', surface: '#ffffff', accent: '#262626', gradient: 'none', gStart: '#ffffff', gEnd: '#e6e6e6', angle: 135, strength: 0, surfaceStyle: 'solid' },
    { id: 'or', name: 'Or', base: '#111113', surface: '#18181b', accent: '#d4a843', gradient: 'linear', gStart: '#2a2110', gEnd: '#111113', angle: 135, strength: 75, surfaceStyle: 'tinted' },
    { id: 'rubis', name: 'Éclipse rubis', base: '#130e10', surface: '#1c1418', accent: '#e05a6d', gradient: 'linear', gStart: '#2f131b', gEnd: '#130e10', angle: 140, strength: 75, surfaceStyle: 'tinted' },
    { id: 'emeraude', name: 'Émeraude', base: '#0f1512', surface: '#161f1a', accent: '#4ade80', gradient: 'radial', gStart: '#153322', gEnd: '#0f1512', angle: 135, strength: 70, surfaceStyle: 'tinted' },
    { id: 'amethyste', name: 'Améthyste', base: '#13101a', surface: '#1b1726', accent: '#a78bfa', gradient: 'aurora', gStart: '#2c1e4a', gEnd: '#13101a', angle: 135, strength: 80, surfaceStyle: 'glass' },
    { id: 'forge', name: 'Forge', base: '#151210', surface: '#1f1a16', accent: '#f59e0b', gradient: 'linear', gStart: '#34200e', gEnd: '#151210', angle: 125, strength: 75, surfaceStyle: 'tinted' },
    { id: 'acier', name: 'Acier givré', base: '#101418', surface: '#171d23', accent: '#cbd5e1', gradient: 'aurora', gStart: '#1c2b3a', gEnd: '#101418', angle: 135, strength: 70, surfaceStyle: 'glass' },
  ];

  /* Tailles du texte, en pour cent. */
  const TEXTES = [100, 115, 130];

  const DEFAULTS = { preset: 'hub', custom: null, compact: false, calme: false, texte: 100 };

  const read = () => {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { ...DEFAULTS }; }
  };
  let prefs = read();

  const rgb = (hex) => {
    const v = String(hex || '#000').replace('#', '');
    const p = v.length === 3 ? v.split('').map((c) => c + c) : v.match(/../g) || ['0', '0', '0'];
    return p.slice(0, 3).map((c) => parseInt(c, 16) || 0);
  };
  const lum = (hex) => {
    const [r, g, b] = rgb(hex).map((c) => { const n = c / 255; return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const rgba = (hex, a) => `rgba(${rgb(hex).join(', ')}, ${a})`;
  /** Melange de deux couleurs, `t` vers la seconde. */
  const mix = (a, b, t) => {
    const x = rgb(a); const y = rgb(b);
    return `#${x.map((c, i) => Math.round(c + (y[i] - c) * t).toString(16).padStart(2, '0')).join('')}`;
  };

  /** Rapproche `couleur` de `vers` jusqu'a 4,5 de contraste sur `fond`. */
  const lisible = (couleur, fond, vers) => {
    const ratio = (x) => { const [h, b] = [lum(x), lum(fond)].sort((p, q) => q - p); return (h + 0.05) / (b + 0.05); };
    let c = couleur;
    for (let t = 0; t <= 1 && ratio(c) < 4.5; t += 0.1) c = mix(couleur, vers, t);
    return c;
  };

  /** Dernier theme sombre choisi : le mode Clair puis Sombre y revient au lieu de l'effacer. */
  function sombreRetenu() {
    if (prefs.sombre === 'perso' && prefs.custom) return { ...PRESETS[0], ...prefs.custom, id: 'perso' };
    return PRESETS.find((p) => p.id === prefs.sombre && p.id !== 'clair') || PRESETS[0];
  }

  /** Mode d'affichage : `clair`, `sombre` ou `systeme`, sans perdre le theme colore. */
  function mode(m) {
    const actuel = prefs.preset;
    const garde = actuel !== 'clair' && actuel !== 'systeme' ? { sombre: actuel } : {};
    if (m === 'clair') set({ ...garde, preset: 'clair' });
    else if (m === 'systeme') set({ ...garde, preset: 'systeme' });
    else set({ ...garde, preset: garde.sombre || prefs.sombre || 'hub' });
  }
  const modeActuel = () => (prefs.preset === 'clair' ? 'clair' : prefs.preset === 'systeme' ? 'systeme' : 'sombre');

  /** « Comme Windows » : sombre ou clair selon le reglage du systeme. */
  const systemDark = () => matchMedia('(prefers-color-scheme: dark)').matches;

  function current() {
    if (prefs.preset === 'perso' && prefs.custom) return { ...PRESETS[0], ...prefs.custom, id: 'perso' };
    // « Comme Windows » en sombre reprend le dernier theme sombre choisi, pas le theme de depart.
    if (prefs.preset === 'systeme') return systemDark() ? sombreRetenu() : PRESETS.find((p) => p.id === 'clair');
    return PRESETS.find((p) => p.id === prefs.preset) || PRESETS[0];
  }

  function apply() {
    const t = current();
    const light = lum(t.base) > 0.42;
    const fg = light ? '#000000' : '#ffffff';
    const alpha = { solid: 1, tinted: 0.86, glass: 0.72 }[t.surfaceStyle] ?? 0.86;
    const blur = { solid: 0, tinted: 8, glass: 14 }[t.surfaceStyle] ?? 8;
    const a = Math.max(0, Math.min(100, t.strength)) / 100;
    let bg = 'none';
    if (t.gradient === 'linear') bg = `linear-gradient(${t.angle}deg, ${rgba(t.gStart, a)}, ${rgba(t.gEnd, a)})`;
    else if (t.gradient === 'radial') bg = `radial-gradient(120% 90% at 0% 0%, ${rgba(t.gStart, a)}, transparent 65%)`;
    else if (t.gradient === 'aurora') bg = `radial-gradient(80% 70% at 0% 0%, ${rgba(t.gStart, a)}, transparent 60%), radial-gradient(80% 70% at 100% 100%, ${rgba(t.gEnd === t.base ? t.gStart : t.gEnd, a * 0.8)}, transparent 60%)`;

    const v = {
      '--th-base': t.base,
      '--th-bg': bg,
      '--fg-rgb': light ? '0 0 0' : '255 255 255',
      '--deep-rgb': rgb(t.surface).join(' '),
      '--text': light ? '#15171a' : '#f2f4f8',
      '--soft': light ? '#3a404c' : '#c9ced8',
      '--muted': light ? '#555b69' : '#a9b2bf',
      // Le plus discret des gris reste a 4,5 de contraste sur une carte.
      '--dim': light ? '#5f6573' : '#929cab',
      '--ok': light ? '#116a3f' : '#46d394',
      '--warn': light ? '#7d5200' : '#e8ae3f',
      '--off': light ? '#b3282d' : '#ff8d8d',
      '--ok-fond': light ? 'rgba(17, 106, 63, .1)' : 'rgba(70, 211, 148, .13)',
      '--warn-fond': light ? 'rgba(125, 82, 0, .1)' : 'rgba(232, 174, 63, .13)',
      '--off-fond': light ? 'rgba(179, 40, 45, .08)' : 'rgba(255, 141, 141, .11)',
      '--line': rgba(fg, light ? 0.11 : 0.09),
      '--line-2': rgba(fg, light ? 0.2 : 0.16),
      '--card-bg': rgba(t.surface, alpha),
      '--card-2': mix(t.surface, fg, light ? 0.04 : 0.06),
      '--hover': mix(t.surface, fg, light ? 0.08 : 0.12),
      '--pop': light ? t.surface : mix(t.surface, t.base, 0.35),
      '--glass': rgba(t.surface, Math.min(0.94, alpha)),
      '--glass-2': rgba(mix(t.surface, fg, 0.06), 0.9),
      '--th-chrome': rgba(light ? mix(t.surface, '#000000', 0.02) : t.surface, 0.9),
      '--th-side': rgba(light ? mix(t.base, '#000000', 0.03) : t.surface, light ? 0.9 : 0.72),
      '--th-blur': `${blur}px`,
      '--acc': t.accent,
      '--acc-ink': (lum(t.accent) + 0.05) / 0.0573 >= 1.05 / (lum(t.accent) + 0.05) ? '#121315' : '#ffffff',
      '--acc-soft': rgba(t.accent, 0.14),
      '--acc-line': rgba(t.accent, 0.4),
      // Tranche du bouton principal : la meme teinte, dans l'ombre (le socle du logo).
      '--acc-socle': mix(t.accent, light ? '#000000' : t.base, light ? 0.45 : 0.58),
      // Accent pose en texte : assombri ou eclairci jusqu'a rester lisible sur une carte.
      '--acc-texte': lisible(t.accent, t.surface, fg),
      '--hub': t.id === 'defaut' || t.id === 'clair' ? (light ? '#1f8f8b' : '#96e9e6') : t.accent,
    };
    const root = document.documentElement;
    for (const [k, val] of Object.entries(v)) root.style.setProperty(k, val);
    root.classList.toggle('theme-clair', light);
    const texte = TEXTES.includes(Number(prefs.texte)) ? Number(prefs.texte) : 100;
    root.style.setProperty('--zoom', String(texte / 100));
    root.classList.toggle('texte-grand', texte > 100);
    const body = document.body;
    if (body) {
      body.classList.toggle('side-compact', Boolean(prefs.compact));
      body.classList.toggle('calme', Boolean(prefs.calme));
    }
  }

  function set(patch) {
    prefs = { ...prefs, ...patch };
    try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* stockage indisponible : le theme vaut pour la session */ }
    apply();
  }

  /** Point de depart du studio : le theme affiche, copie pour etre modifie. */
  const editable = () => {
    const { id, name, ...rest } = current();
    return rest;
  };

  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (prefs.preset === 'systeme') apply(); });
  apply();
  document.addEventListener('DOMContentLoaded', apply);

  window.hubTheme = { PRESETS, TEXTES, get: () => prefs, current, set, apply, editable, mode, modeActuel, reset: () => set({ ...DEFAULTS, texte: prefs.texte }) };
})();
