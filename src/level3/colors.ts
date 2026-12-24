// Color scales: piecewise-linear stops in data units.

export type Stop = [value: number, color: string, alpha?: number];

export interface ColorScale {
  id: string;
  units: string;
  stops: Stop[];
  /** categorical scales map exact values to colors with labels */
  categories?: { value: number; color: string; label: string; short: string }[];
  /** legend tick values */
  ticks: number[];
  rangeFoldColor?: string;
}

function hex(c: string): [number, number, number] {
  const h = c.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function colorAt(scale: ColorScale, v: number): [number, number, number, number] {
  if (scale.categories) {
    const c = scale.categories.find((k) => k.value === v);
    if (!c) return [0, 0, 0, 0];
    const [r, g, b] = hex(c.color);
    return [r, g, b, 255];
  }
  const s = scale.stops;
  if (v < s[0][0]) return [0, 0, 0, 0];
  if (v >= s[s.length - 1][0]) {
    const [r, g, b] = hex(s[s.length - 1][1]);
    return [r, g, b, Math.round(255 * (s[s.length - 1][2] ?? 1))];
  }
  for (let i = 0; i < s.length - 1; i++) {
    const [v0, c0, a0 = 1] = s[i];
    const [v1, c1, a1 = 1] = s[i + 1];
    if (v >= v0 && v < v1) {
      const t = (v - v0) / (v1 - v0);
      const A = hex(c0);
      const B = hex(c1);
      return [
        Math.round(A[0] + (B[0] - A[0]) * t),
        Math.round(A[1] + (B[1] - A[1]) * t),
        Math.round(A[2] + (B[2] - A[2]) * t),
        Math.round(255 * (a0 + (a1 - a0) * t)),
      ];
    }
  }
  return [0, 0, 0, 0];
}

/** Legend position (0..1) of a value: stops are spaced evenly, so nonlinear scales stay readable. */
export function legendPos(scale: ColorScale, v: number): number {
  const s = scale.stops;
  const n = s.length - 1;
  if (v <= s[0][0]) return 0;
  for (let i = 0; i < n; i++) {
    if (v < s[i + 1][0]) return (i + (v - s[i][0]) / (s[i + 1][0] - s[i][0])) / n;
  }
  return 1;
}

export function cssGradient(scale: ColorScale): string {
  if (scale.categories) return '';
  const s = scale.stops;
  const parts = s.map(([, c, a = 1], i) => {
    const [r, g, b] = hex(c);
    return `rgba(${r},${g},${b},${Math.max(a, 0.25)}) ${((i / (s.length - 1)) * 100).toFixed(1)}%`;
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

export const SCALES: Record<string, ColorScale> = {
  reflectivity: {
    id: 'reflectivity',
    units: 'dBZ',
    stops: [
      [0, '#2a3350', 0],
      [5, '#3b4a6b', 0.35],
      [10, '#3f8fb0', 0.8],
      [15, '#36c2c9'],
      [20, '#2fd27a'],
      [27, '#16a34a'],
      [33, '#0b6e2e'],
      [36, '#f3e03b'],
      [42, '#f7a51f'],
      [47, '#f26522'],
      [52, '#e0262d'],
      [57, '#a3111f'],
      [61, '#e43fd9'],
      [66, '#8f2bff'],
      [71, '#f4f1ff'],
      [80, '#9be7ff'],
    ],
    ticks: [10, 20, 30, 40, 50, 60, 70],
  },
  velocity: {
    id: 'velocity',
    units: 'kt',
    stops: [
      [-140, '#c4ffff'],
      [-100, '#00ffe0'],
      [-70, '#00ff7a'],
      [-45, '#00dc3c'],
      [-25, '#00a82c'],
      [-10, '#00701f'],
      [-1, '#1f4229'],
      [0, '#363636'],
      [1, '#4a2222'],
      [10, '#8a0012'],
      [25, '#cc0018'],
      [45, '#ff1a1a'],
      [70, '#ff7000'],
      [100, '#ffcc00'],
      [140, '#fff7a0'],
    ],
    ticks: [-100, -50, -20, 0, 20, 50, 100],
    rangeFoldColor: '#6b3fa0',
  },
  zdr: {
    id: 'zdr',
    units: 'dB',
    stops: [
      [-8, '#262626'],
      [-2, '#5a5a5a'],
      [-0.5, '#9a9a9a'],
      [0, '#c9c9d6'],
      [0.5, '#4060d8'],
      [1, '#3aa0ff'],
      [1.5, '#2fd27a'],
      [2, '#b6e03a'],
      [2.5, '#f3e03b'],
      [3, '#f7a51f'],
      [4, '#e0262d'],
      [5, '#a3111f'],
      [6, '#ff6ad5'],
      [8, '#ffffff'],
    ],
    ticks: [-2, 0, 1, 2, 3, 4, 6],
  },
  cc: {
    id: 'cc',
    units: 'ρhv',
    stops: [
      [0.2, '#120f2e'],
      [0.45, '#2a2a8c'],
      [0.6, '#3a5ad8'],
      [0.7, '#3aa0ff'],
      [0.8, '#2fd27a'],
      [0.85, '#a8e03a'],
      [0.9, '#f3e03b'],
      [0.93, '#f7a51f'],
      [0.95, '#f26522'],
      [0.97, '#e0262d'],
      [0.985, '#a3111f'],
      [1.0, '#e9a6ff'],
      [1.05, '#ffffff'],
    ],
    ticks: [0.2, 0.5, 0.7, 0.8, 0.9, 0.95, 1.0],
  },
  kdp: {
    id: 'kdp',
    units: '°/km',
    stops: [
      [-2, '#4a4a4a', 0.6],
      [-0.25, '#7a7a7a', 0.5],
      [0, '#9aa0b0', 0.35],
      [0.25, '#3a5ad8'],
      [0.75, '#3aa0ff'],
      [1.25, '#2fd27a'],
      [2, '#f3e03b'],
      [3, '#f7a51f'],
      [4, '#e0262d'],
      [6, '#e43fd9'],
      [8, '#ffffff'],
    ],
    ticks: [-1, 0, 1, 2, 4, 6, 8],
  },
  hc: {
    id: 'hc',
    units: '',
    stops: [],
    ticks: [],
    categories: [
      { value: 10, color: '#7f8c8d', label: 'Biological', short: 'BI' },
      { value: 20, color: '#8e5a2b', label: 'Ground clutter / AP', short: 'GC' },
      { value: 30, color: '#a6e3ff', label: 'Ice crystals', short: 'IC' },
      { value: 40, color: '#3d8bfd', label: 'Dry snow', short: 'DS' },
      { value: 50, color: '#b46bff', label: 'Wet snow', short: 'WS' },
      { value: 60, color: '#4cd964', label: 'Light/moderate rain', short: 'RA' },
      { value: 70, color: '#168a3a', label: 'Heavy rain', short: 'HR' },
      { value: 80, color: '#ffd60a', label: 'Big drops', short: 'BD' },
      { value: 90, color: '#ff9f0a', label: 'Graupel', short: 'GR' },
      { value: 100, color: '#ff3b30', label: 'Hail, possibly with rain', short: 'HA' },
      { value: 110, color: '#c2185b', label: 'Large hail', short: 'LH' },
      { value: 120, color: '#ff00ff', label: 'Giant hail', short: 'GH' },
      { value: 140, color: '#d0d0d0', label: 'Unknown', short: 'UK' },
      { value: 150, color: '#5e3c99', label: 'Range folded', short: 'RF' },
    ],
  },
  vil: {
    id: 'vil',
    units: 'kg/m²',
    stops: [
      [0.5, '#2a4a7a', 0.6],
      [2, '#2f6fb5'],
      [5, '#36c2c9'],
      [10, '#2fd27a'],
      [15, '#16a34a'],
      [20, '#f3e03b'],
      [30, '#f7a51f'],
      [40, '#e0262d'],
      [55, '#a3111f'],
      [65, '#e43fd9'],
      [80, '#ffffff'],
    ],
    ticks: [5, 10, 20, 30, 40, 55, 70],
  },
  tops: {
    id: 'tops',
    units: 'kft',
    stops: [
      [0, '#1d3b6e', 0.7],
      [10, '#2f6fb5'],
      [15, '#36c2c9'],
      [20, '#2fd27a'],
      [25, '#8ad12a'],
      [30, '#f3e03b'],
      [35, '#f7a51f'],
      [40, '#e0262d'],
      [45, '#a3111f'],
      [50, '#e43fd9'],
      [60, '#ffffff'],
    ],
    ticks: [10, 20, 30, 40, 50, 60],
  },
  accum: {
    id: 'accum',
    units: 'in',
    stops: [
      [0.005, '#1b3a5c', 0.55],
      [0.1, '#2f6fb5'],
      [0.25, '#36c2c9'],
      [0.5, '#2fd27a'],
      [0.75, '#16a34a'],
      [1, '#f3e03b'],
      [1.5, '#f7a51f'],
      [2, '#e0262d'],
      [3, '#a3111f'],
      [4, '#e43fd9'],
      [6, '#ffffff'],
    ],
    ticks: [0.1, 0.5, 1, 2, 3, 4, 6],
  },
  rate: {
    id: 'rate',
    units: 'in/hr',
    stops: [
      [0.005, '#1b3a5c', 0.55],
      [0.05, '#2f6fb5'],
      [0.1, '#36c2c9'],
      [0.25, '#2fd27a'],
      [0.5, '#f3e03b'],
      [1, '#f7a51f'],
      [2, '#e0262d'],
      [3, '#e43fd9'],
      [4, '#ffffff'],
    ],
    ticks: [0.05, 0.25, 0.5, 1, 2, 3, 4],
  },
  accumDiff: {
    id: 'accumDiff',
    units: 'in',
    stops: [
      [-3, '#5a1a8c'],
      [-1, '#3a5ad8'],
      [-0.25, '#3aa0ff', 0.8],
      [-0.01, '#2a3350', 0.2],
      [0.01, '#4a3320', 0.2],
      [0.25, '#f7a51f', 0.8],
      [1, '#e0262d'],
      [3, '#ffffff'],
    ],
    ticks: [-3, -1, 0, 1, 3],
  },
};
