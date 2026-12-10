'use strict';
const os = require('node:os');

/** Nom d'OS au sens des metadonnees Mojang. */
function osName() {
  switch (process.platform) {
    case 'win32': return 'windows';
    case 'darwin': return 'osx';
    default: return 'linux';
  }
}

function osArch() {
  return process.arch === 'ia32' ? 'x86' : process.arch; // x64, arm64, x86
}

/** Cle du manifeste des runtimes Java de Mojang. */
function javaPlatform() {
  const a = process.arch;
  if (process.platform === 'win32') return a === 'arm64' ? 'windows-arm64' : a === 'ia32' ? 'windows-x86' : 'windows-x64';
  if (process.platform === 'darwin') return a === 'arm64' ? 'mac-os-arm64' : 'mac-os';
  return a === 'ia32' ? 'linux-i386' : 'linux';
}

/**
 * Evalue les "rules" Mojang : la derniere regle qui matche l'emporte,
 * et une liste de regles qui ne matche rien vaut refus.
 */
function allowed(rules, features = {}) {
  if (!rules || rules.length === 0) return true;
  let verdict = false;
  for (const rule of rules) {
    if (!matches(rule, features)) continue;
    verdict = rule.action === 'allow';
  }
  return verdict;
}

function matches(rule, features) {
  if (rule.os) {
    if (rule.os.name && rule.os.name !== osName()) return false;
    if (rule.os.arch && rule.os.arch !== osArch()) return false;
    if (rule.os.version && !new RegExp(rule.os.version).test(os.release())) return false;
  }
  if (rule.features) {
    for (const [k, v] of Object.entries(rule.features)) {
      if (Boolean(features[k]) !== Boolean(v)) return false;
    }
  }
  return true;
}

/** Aplatit une liste d'arguments Mojang (chaines + objets a regles). */
function flattenArgs(args, features = {}) {
  const out = [];
  for (const a of args || []) {
    if (typeof a === 'string') { out.push(a); continue; }
    if (!allowed(a.rules, features)) continue;
    out.push(...(Array.isArray(a.value) ? a.value : [a.value]));
  }
  return out;
}

module.exports = { osName, osArch, javaPlatform, allowed, flattenArgs };
