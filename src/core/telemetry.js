'use strict';
const { spawn } = require('node:child_process');
const os = require('node:os');

/**
 * Processeur et memoire du jeu pendant la partie, toutes les deux secondes.
 *
 * Sous Windows, un seul PowerShell reste ouvert et ecrit une ligne par mesure :
 * en relancer un a chaque mesure couterait plus que ce qu'il mesure. Le temps
 * processeur est rendu en millisecondes entieres pour ne dependre d'aucun
 * separateur decimal regional. Ailleurs, `ps` suffit.
 *
 * Rend une fonction d'arret.
 */
function start(pid, onSample, { every = 2000 } = {}) {
  const cores = Math.max(1, os.cpus().length);
  let last = null;
  let stopped = false;

  const sample = (cpuMs, bytes) => {
    const now = Date.now();
    if (last) {
      const cpu = ((cpuMs - last.cpuMs) / Math.max(1, now - last.at)) * 100 / cores;
      onSample({ cpu: Math.max(0, Math.min(100, Math.round(cpu))), ram: bytes, at: now });
    }
    last = { cpuMs, at: now };
  };

  if (process.platform === 'win32') {
    const script = `$ErrorActionPreference='Stop'; while ($true) { $p = Get-Process -Id ${Number(pid)}; `
      + `Write-Output ('{0};{1}' -f [int64]$p.TotalProcessorTime.TotalMilliseconds, [int64]$p.WorkingSet64); Start-Sleep -Milliseconds ${every} }`;
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let buffer = '';
    ps.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        const [cpuMs, bytes] = line.split(';').map(Number);
        if (Number.isFinite(cpuMs) && Number.isFinite(bytes)) sample(cpuMs, bytes);
      }
    });
    ps.on('error', () => {});
    return () => { if (!stopped) { stopped = true; ps.kill(); } };
  }

  // ps donne le temps processeur cumule (mm:ss) et la memoire residente en Kio.
  const timer = setInterval(() => {
    const ps = spawn('ps', ['-o', 'time=,rss=', '-p', String(pid)]);
    let out = '';
    ps.stdout.on('data', (c) => { out += c; });
    ps.on('close', () => {
      const [time, rss] = out.trim().split(/\s+/);
      if (!time || !rss) return;
      const parts = time.split(/[:-]/).map(Number).reverse();
      const seconds = (parts[0] || 0) + (parts[1] || 0) * 60 + (parts[2] || 0) * 3600 + (parts[3] || 0) * 86400;
      sample(seconds * 1000, Number(rss) * 1024);
    });
    ps.on('error', () => {});
  }, every);
  return () => { stopped = true; clearInterval(timer); };
}

module.exports = { start };
