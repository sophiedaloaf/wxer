// The render dialog's little graphs: how hard the computer is working while it renders.
// The desktop app can ask the system (electron/stats.js); a browser may not, so there it's
// the time each frame takes and the page's own memory.

interface Stats {
  cpu: number;
  memory: { used: number; total: number };
  gpu: { load: number; used?: number; total?: number } | null;
}
interface StatsBridge {
  startStats?(): void;
  stopStats?(): void;
  stats?(): Promise<Stats>;
}
const bridge = (window as unknown as { wxerDesktop?: StatsBridge }).wxerDesktop;
const KEEP = 90; // seconds across a graph
const gb = (n: number) => `${(n / 2 ** 30).toFixed(1)} GB`;

export interface LoadGraphs {
  el: HTMLElement;
  /** a frame took this long, s */
  frame(seconds: number): void;
  stop(): void;
}

export function loadGraphs(): LoadGraphs {
  const el = document.createElement('div');
  el.className = 'rd-graphs';
  const add = (name: string) => {
    const box = document.createElement('div');
    box.className = 'rd-graph';
    box.innerHTML = `<div><span>${name}</span><b>–</b></div><canvas role="img" aria-label="${name}"></canvas>`;
    const value = box.querySelector('b')!, canvas = box.querySelector('canvas')!;
    const data: number[] = [];
    el.append(box);
    return (v: number | null, label: string, max = 1) => {
      value.textContent = label;
      if (v !== null) data.push(v);
      if (data.length > KEEP) data.shift();
      draw(canvas, data, max || Math.max(...data, 1e-3) * 1.15);
    };
  };
  let last = 0;
  const speed = add('Time per frame');
  const system = bridge?.stats;
  const gpu = system && add('GPU'), cpu = system && add('CPU'), mem = add('Memory');
  const heap = () => (performance as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  if (!system && !heap()) el.lastElementChild!.remove();

  bridge?.startStats?.();
  const tick = async () => {
    if (last) speed(last, last < 10 ? `${last.toFixed(last < 1 ? 2 : 1)} s` : `${Math.round(last)} s`, 0);
    if (system) {
      const s = await system().catch(() => null);
      if (!s) return;
      if (s.gpu) gpu!(s.gpu.load, `${Math.round(s.gpu.load * 100)}%${s.gpu.used ? ` · ${gb(s.gpu.used)}` : ''}`);
      cpu!(s.cpu, `${Math.round(s.cpu * 100)}%`);
      mem(s.memory.used / s.memory.total, `${gb(s.memory.used)} of ${Math.round(s.memory.total / 2 ** 30)}`);
    } else if (heap()) mem(heap()!.usedJSHeapSize / heap()!.jsHeapSizeLimit, `${gb(heap()!.usedJSHeapSize)}`);
  };
  const timer = setInterval(tick, 1000);
  void tick();
  return {
    el,
    frame: (s) => (last = s),
    stop() {
      clearInterval(timer);
      bridge?.stopStats?.();
    },
  };
}

function draw(canvas: HTMLCanvasElement, data: number[], max: number) {
  const r = devicePixelRatio || 1, w = Math.round(canvas.clientWidth * r), h = Math.round(canvas.clientHeight * r);
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) (canvas.width = w), (canvas.height = h);
  const c = canvas.getContext('2d')!;
  c.clearRect(0, 0, w, h);
  c.fillStyle = 'rgba(255,255,255,.1)';
  c.fillRect(0, h - r, w, r);
  if (data.length < 2) return;
  const line = 1.75 * r;
  const x = (i: number) => w - ((data.length - 1 - i) / (KEEP - 1)) * w;
  const y = (v: number) => h - r - Math.min(1, v / max) * (h - r - line);
  c.beginPath();
  data.forEach((v, i) => c.lineTo(x(i), y(v)));
  c.strokeStyle = '#6db3f2';
  c.lineWidth = line;
  c.lineJoin = 'round';
  c.stroke();
  c.lineTo(w, h);
  c.lineTo(x(0), h);
  c.fillStyle = 'rgba(109,179,242,.16)';
  c.fill();
}
