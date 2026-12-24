// How hard the computer is working, for the render dialog's graphs: CPU and memory from the
// system, the graphics card from whatever this platform has to ask. Runs only while a
// render is on.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

let child = null, timer = null, users = 0;
let gpu = null; // { load: 0…1, used?, total? (bytes) }

function lines(cmd, args, onLine, onFail) {
  const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let rest = '', got = false;
  p.stdout.on('data', (d) => {
    const parts = (rest + d).split(/\r?\n/);
    rest = parts.pop();
    for (const l of parts) if (l.trim()) got = onLine(l) || got;
  });
  let failed = false;
  const fail = () => {
    if (failed || got || child !== p) return;
    failed = true;
    child = null;
    onFail?.();
  };
  p.on('error', fail);
  p.on('exit', fail);
  child = p;
}

function watchGpu() {
  const nvidia = (next) =>
    lines('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits', '-lms', '1000'], (l) => {
      const [u, used, total] = l.split(',').map(Number);
      if (!Number.isFinite(u)) return false;
      gpu = { load: u / 100, used: used * 2 ** 20, total: total * 2 ** 20 };
      return true;
    }, next);
  if (process.platform === 'win32')
    // any other card: Windows' own counters, one per program and engine
    nvidia(() =>
      lines('typeperf', ['\\GPU Engine(*engtype_3D)\\Utilization Percentage', '-si', '1'], (l) => {
        const v = l.split('","').slice(1).map((x) => parseFloat(x));
        if (!v.length || !v.some(Number.isFinite)) return false;
        gpu = { load: Math.min(1, v.reduce((a, b) => a + (b || 0), 0) / 100) };
        return true;
      }),
    );
  else if (process.platform === 'darwin') {
    const ask = () =>
      execFile('ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator'], (e, out) => {
        const m = /"Device Utilization %"=(\d+)/.exec(out ?? '');
        if (m) gpu = { load: +m[1] / 100 };
      });
    ask();
    timer = setInterval(ask, 1000);
  } else
    nvidia(() => {
      timer = setInterval(() => {
        try {
          gpu = { load: +fs.readFileSync('/sys/class/drm/card0/device/gpu_busy_percent', 'utf8') / 100 };
        } catch {
          /* not that kind of card */
        }
      }, 1000);
    });
}

const times = () => os.cpus().reduce((s, c) => ({ idle: s.idle + c.times.idle, all: s.all + Object.values(c.times).reduce((a, b) => a + b, 0) }), { idle: 0, all: 0 });
let last = times();

export function startStats() {
  if (users++) return;
  last = times();
  watchGpu();
}
export function stopStats() {
  if (!users || --users) return;
  clearInterval(timer);
  const p = child;
  child = timer = gpu = null;
  p?.kill();
}
export function readStats() {
  const t = times(), all = t.all - last.all;
  const cpu = all > 0 ? 1 - (t.idle - last.idle) / all : 0;
  last = t;
  const total = os.totalmem();
  return { cpu, memory: { used: total - os.freemem(), total }, gpu };
}
